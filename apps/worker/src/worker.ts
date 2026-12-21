import { existsSync } from 'node:fs';
import { createDb } from '@aiw/db';
import {
  chatSender,
  codeHostFor,
  CodexAgent,
  playwrightVersionOf,
  DockerContainers,
  LocalSandbox,
  createModels,
  emailSender,
  followUpOverdueQuestions,
  remindColleagues,
  GoogleTokenBroker,
  GoogleDrive,
  GoogleWorkspace,
  PubSubEvents,
  readServiceAccountKey,
  ServiceAccountTokens,
  TicketDirectory,
  ticketCommentSender,
  type ChannelSender,
  type SetupDeps,
  type WorkDeps,
} from '@aiw/engine';
import { findRoleTemplate } from '@aiw/workforce';
import { SecretBox } from '@aiw/platform';
import { GoogleRunner } from './google-runner';
import { ReviewRunner } from './review-runner';
import { TicketRunner } from './ticket-runner';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createLogger, resolveLogFormat, startTelemetry, stopTelemetry } from '@aiw/logger';
import { Client, Connection } from '@temporalio/client';
import { NativeConnection, Runtime, Worker } from '@temporalio/worker';
import { createActivities } from './activities';
import { loadWorkerConfig } from './config';
import { ActivityLoggingInterceptor, createTemporalLogger } from './logging';
import { forwardProductEvents } from './analytics';
import { sweepConversations, sweepMessages } from './sweep';

const config = loadWorkerConfig();
const logger = createLogger({
  service: 'worker',
  version: config.SERVICE_VERSION,
  env: config.APP_ENV,
  level: config.LOG_LEVEL,
  format: resolveLogFormat(config.LOG_FORMAT, config.NODE_ENV),
});

startTelemetry({
  service: 'worker',
  version: config.SERVICE_VERSION,
  otlpEndpoint: config.OTEL_EXPORTER_OTLP_ENDPOINT,
});
process.on('unhandledRejection', (reason) =>
  logger.error({ err: reason }, 'unhandled promise rejection'),
);

Runtime.install({
  logger: createTemporalLogger(logger, config.LOG_LEVEL === 'debug' ? 'DEBUG' : 'INFO'),
});

/**
 * In production the workflows are pre-bundled at build time. Everywhere else Temporal
 * bundles the source, so a bundle left over from `pnpm build` can never hide new or
 * changed workflows in development.
 */
function workflowSource(): { workflowBundle: { codePath: string } } | { workflowsPath: string } {
  const bundlePath = fileURLToPath(new URL('../workflow-bundle.js', import.meta.url));
  if (config.NODE_ENV === 'production') {
    if (!existsSync(bundlePath)) {
      logger.fatal({ bundle_path: bundlePath }, 'workflow bundle missing; run the worker build');
      process.exit(1);
    }
    return { workflowBundle: { codePath: bundlePath } };
  }
  return { workflowsPath: fileURLToPath(new URL('./workflows/index.ts', import.meta.url)) };
}

async function connect(): Promise<NativeConnection> {
  for (let attempt = 1; ; attempt++) {
    try {
      const connection = await NativeConnection.connect({ address: config.TEMPORAL_ADDRESS });
      logger.info({ address: config.TEMPORAL_ADDRESS }, 'connected to Temporal');
      return connection;
    } catch (err) {
      const delayMs = Math.min(30_000, 1000 * 2 ** Math.min(attempt, 5));
      logger.warn(
        { err, attempt, retry_in_ms: delayMs, address: config.TEMPORAL_ADDRESS },
        'cannot reach Temporal; retrying',
      );
      await new Promise((resolve) => setTimeout(resolve, delayMs));
    }
  }
}

const db = createDb({
  connectionString: config.DATABASE_URL,
  poolMax: config.DATABASE_POOL_MAX,
  logger,
});

const models = createModels(config);
if (models.llm) logger.info({ model: models.llm.model }, 'message classifier enabled');
else logger.warn('message classifier is off: OPENAI_API_KEY is not set');
if (models.embedder) logger.info({ model: models.embedder.model }, 'memory embeddings enabled');
else logger.warn('memory embeddings are off: VOYAGE_API_KEY is not set');
// Ticket trackers: each AI employee's own account, connected during onboarding.
const ticketDirectory = config.TOKEN_ENCRYPTION_KEY
  ? new TicketDirectory({ db, secrets: new SecretBox(config.TOKEN_ENCRYPTION_KEY), logger })
  : null;
if (ticketDirectory) {
  logger.info(
    { per_hour: config.TICKET_ACTIONS_PER_HOUR },
    "ticket trackers come from each employee's connected tools",
  );
} else {
  logger.warn('ticket trackers are off: TOKEN_ENCRYPTION_KEY is needed to read tool credentials');
}

const chatSettings =
  config.GOOGLE_CLIENT_ID &&
  config.GOOGLE_CLIENT_SECRET &&
  config.TOKEN_ENCRYPTION_KEY &&
  config.GOOGLE_CLOUD_PROJECT &&
  config.CHAT_EVENTS_TOPIC &&
  config.CHAT_EVENTS_SUBSCRIPTION
    ? {
        clientId: config.GOOGLE_CLIENT_ID,
        clientSecret: config.GOOGLE_CLIENT_SECRET,
        key: config.TOKEN_ENCRYPTION_KEY,
        topic: `projects/${config.GOOGLE_CLOUD_PROJECT}/topics/${config.CHAT_EVENTS_TOPIC}`,
        subscription: `projects/${config.GOOGLE_CLOUD_PROJECT}/subscriptions/${config.CHAT_EVENTS_SUBSCRIPTION}`,
      }
    : null;
const broker = chatSettings
  ? new GoogleTokenBroker({
      db,
      secrets: new SecretBox(chatSettings.key),
      clientId: chatSettings.clientId,
      clientSecret: chatSettings.clientSecret,
      logger,
    })
  : null;
const google = broker ? new GoogleWorkspace(broker, logger) : null;
if (!chatSettings) {
  logger.warn(
    'google chat and gmail are off: set the Google client, TOKEN_ENCRYPTION_KEY, GOOGLE_CLOUD_PROJECT, CHAT_EVENTS_TOPIC and CHAT_EVENTS_SUBSCRIPTION',
  );
}

// The Figma MCP server Codex starts during ticket work, when the employee has Figma connected:
// figma-mcp.js next to this file when built, or the TypeScript source through tsx in dev.
const here = fileURLToPath(import.meta.url);
const figmaServer = here.endsWith('.ts')
  ? {
      command: process.execPath,
      args: ['--import', import.meta.resolve('tsx'), join(dirname(here), 'figma-mcp.ts')],
    }
  : { command: process.execPath, args: [join(dirname(here), 'figma-mcp.js')] };

// Code questions: the employee's coding agent (Codex) in a temporary checkout.
const code =
  config.CODE_AGENT === 'codex' && config.OPENAI_API_KEY && config.TOKEN_ENCRYPTION_KEY
    ? {
        db,
        secrets: new SecretBox(config.TOKEN_ENCRYPTION_KEY),
        sandbox: new LocalSandbox(),
        // Codex's own default model may not be enabled for this key: use the app's model.
        agent: new CodexAgent({
          apiKey: config.OPENAI_API_KEY,
          model: config.CODEX_MODEL || config.OPENAI_MODEL,
          figmaServer,
        }),
        logger,
        perDay: config.CODE_SESSIONS_PER_DAY,
        timeoutMs: config.CODE_SESSION_SECONDS * 1000,
      }
    : null;
if (code) {
  logger.info(
    {
      agent: 'codex',
      model: config.CODEX_MODEL || config.OPENAI_MODEL,
      session_s: config.CODE_SESSION_SECONDS,
      per_day: config.CODE_SESSIONS_PER_DAY,
    },
    'code questions enabled: read-only, in a temporary checkout',
  );
} else {
  logger.warn('code questions are off (CODE_AGENT, OPENAI_API_KEY or TOKEN_ENCRYPTION_KEY)');
}

// Ticket work: the coding agent changes the code; the project's install and checks run in
// Docker containers; the employee opens the pull request.
let work: WorkDeps | null = null;
let setup: SetupDeps | null = null;
if (config.WORK_SANDBOX === 'docker' && code && ticketDirectory) {
  const containers = new DockerContainers({
    ...(config.DOCKER_PATH ? { docker: config.DOCKER_PATH } : {}),
    cpus: config.WORK_CPUS,
    memoryMb: config.WORK_MEMORY_MB,
    installNetwork: config.WORK_NETWORK,
  });
  const docker = await containers.available();
  if (docker && !(await containers.installNetworkReady())) {
    logger.error(
      { network: config.WORK_NETWORK },
      'the docker network for installing dependencies does not exist: ticket work will fail until it is created (deploy/README.md)',
    );
  }
  // Dev evidence: screenshots of web frontend changes, on the ticket.
  const evidenceVersion =
    config.EVIDENCE_IMAGE === 'off' ? null : playwrightVersionOf(config.EVIDENCE_IMAGE);
  const evidence = evidenceVersion
    ? { image: config.EVIDENCE_IMAGE, playwright: evidenceVersion }
    : null;
  // On even when Docker is down now: each piece of work checks it, and says so if it is down.
  {
    work = {
      db,
      secrets: code.secrets,
      sandbox: code.sandbox,
      containers,
      agent: code.agent,
      tickets: ticketDirectory,
      logger,
      perDay: config.WORK_PER_DAY,
      timeoutMs: config.WORK_SESSION_MINUTES * 60_000,
      stepTimeoutMs: config.WORK_STEP_MINUTES * 60_000,
      maxRounds: config.WORK_MAX_ROUNDS,
      evidence,
      // Evidence in each employee's own Drive (when its account allows Drive).
      drive: broker ? new GoogleDrive(broker, logger) : null,
    };
    setup = {
      db,
      secrets: code.secrets,
      sandbox: code.sandbox,
      containers,
      logger,
      specialtyOf: (roleKey) => findRoleTemplate(roleKey)?.specialty ?? null,
      stepTimeoutMs: config.WORK_STEP_MINUTES * 60_000,
      evidence,
    };
    logger.info(
      {
        docker,
        per_day: config.WORK_PER_DAY,
        session_min: config.WORK_SESSION_MINUTES,
        rounds: config.WORK_MAX_ROUNDS,
        evidence: evidence?.image ?? 'off',
        drive: broker ? 'on' : 'off',
      },
      'ticket work enabled: code changes checked in Docker containers',
    );
    if (!docker) {
      logger.error(
        'Docker is not running on this machine: ticket work and repository checks are refused until it is (start Docker Desktop, or set WORK_SANDBOX=off)',
      );
    }
  }
} else {
  logger.warn('ticket work is off (WORK_SANDBOX, code questions or ticket trackers are off)');
}

// A sender for each channel that is set up: the engine delivers through these.
const senders: Record<string, ChannelSender> = {
  ...(google ? { google_chat: chatSender(google), gmail: emailSender(google, logger) } : {}),
  // Replies to ticket comments use the replying employee's own account.
  ...(ticketDirectory
    ? {
        jira: ticketCommentSender(
          async (t) => (await ticketDirectory.forEmployee(t.orgId, t.employeeId))?.tracker ?? null,
          logger,
        ),
      }
    : {}),
};
logger.info({ channels: Object.keys(senders) }, 'reply channels ready');

const connection = await connect();
const worker = await Worker.create({
  connection,
  namespace: config.TEMPORAL_NAMESPACE,
  taskQueue: config.TEMPORAL_TASK_QUEUE,
  ...workflowSource(),
  activities: createActivities({
    logger,
    db,
    ...models,
    ticketActionsPerHour: config.TICKET_ACTIONS_PER_HOUR,
    ticketDirectory,
    code,
    work,
    setup,
    senders,
  }),
  interceptors: { activity: [() => ({ inbound: new ActivityLoggingInterceptor(logger) })] },
});

// The sweep starts workflows, so it needs a client connection as well as the worker's.
const clientConnection = await Connection.connect({ address: config.TEMPORAL_ADDRESS });
const client = new Client({ connection: clientConnection, namespace: config.TEMPORAL_NAMESPACE });
let sweeping = false;
const sweep = async () => {
  if (sweeping) return;
  sweeping = true;
  try {
    await sweepMessages({ db, client, taskQueue: config.TEMPORAL_TASK_QUEUE, logger });
    // Questions to colleagues: a reminder halfway through the wait, and when nobody answered
    // in time, the person who was waiting is told.
    await remindColleagues({ db, senders, logger }).catch((err: unknown) =>
      logger.error({ err }, 'colleague reminders failed'),
    );
    await followUpOverdueQuestions({ db, senders, logger }).catch((err: unknown) =>
      logger.error({ err }, 'question follow-up failed'),
    );
    if (models.llm) {
      await sweepConversations({
        db,
        client,
        taskQueue: config.TEMPORAL_TASK_QUEUE,
        logger,
        quietSeconds: config.FACT_QUIET_MINUTES * 60,
      });
    }
  } catch (err) {
    logger.error({ err }, 'message sweep failed');
  } finally {
    sweeping = false;
  }
};
const sweepTimer = setInterval(() => void sweep(), config.MESSAGE_SWEEP_SECONDS * 1000);

// Product events go to Google Analytics when it is set up; they are stored either way.
const ga =
  config.GA_MEASUREMENT_ID && config.GA_API_SECRET
    ? { measurementId: config.GA_MEASUREMENT_ID, apiSecret: config.GA_API_SECRET }
    : null;
let forwarding = false;
const forwardEvents = async () => {
  if (!ga || forwarding) return;
  forwarding = true;
  try {
    await forwardProductEvents({ db, ga, logger });
  } catch (err) {
    logger.error({ err }, 'forwarding product events failed');
  } finally {
    forwarding = false;
  }
};
const analyticsTimer = ga
  ? setInterval(() => void forwardEvents(), config.ANALYTICS_FORWARD_SECONDS * 1000)
  : undefined;
if (ga) {
  logger.info(
    { every_s: config.ANALYTICS_FORWARD_SECONDS },
    'product events go to Google Analytics',
  );
} else {
  logger.info('Google Analytics is not set up: product events are stored only');
}

// The event queue is read as Ontenure's service account, for every company at once.
let events: PubSubEvents | null = null;
if (chatSettings) {
  if (!config.GOOGLE_EVENTS_KEY_FILE) {
    logger.error(
      'google chat and gmail intake is off: set GOOGLE_EVENTS_KEY_FILE to the service account key that reads the event queue',
    );
  } else {
    try {
      const tokens = new ServiceAccountTokens(
        await readServiceAccountKey(config.GOOGLE_EVENTS_KEY_FILE),
      );
      events = new PubSubEvents(tokens, logger);
      logger.info(
        { service_account: tokens.email, subscription: chatSettings.subscription },
        'google events are read as the service account',
      );
    } catch (err) {
      logger.error(
        { err },
        'google chat and gmail intake is off: the service account key is unusable',
      );
    }
  }
}

const googleIntake =
  chatSettings && broker && google && events
    ? new GoogleRunner({
        db,
        google,
        broker,
        events,
        client,
        logger,
        taskQueue: config.TEMPORAL_TASK_QUEUE,
        topic: chatSettings.topic,
        subscription: chatSettings.subscription,
      })
    : null;
googleIntake?.start();

// Ticket comments as an intake, for employees that have it switched on.
const ticketIntake = ticketDirectory
  ? new TicketRunner({
      db,
      directory: ticketDirectory,
      client,
      taskQueue: config.TEMPORAL_TASK_QUEUE,
      logger,
      pollSeconds: config.TICKET_POLL_SECONDS,
    })
  : null;
ticketIntake?.start();

// Review comments on the pull requests AI employees opened (with ticket work on).
const reviewWatcher =
  work && config.REVIEW_MAX_REVISIONS > 0
    ? new ReviewRunner({
        db,
        reviews: {
          db,
          secrets: work.secrets,
          logger,
          quietMs: config.REVIEW_QUIET_MINUTES * 60_000,
          maxRevisions: config.REVIEW_MAX_REVISIONS,
          codeHost: codeHostFor,
        },
        client,
        taskQueue: config.TEMPORAL_TASK_QUEUE,
        logger,
        pollSeconds: config.REVIEW_POLL_SECONDS,
      })
    : null;
if (work && !reviewWatcher) logger.warn('review comments are off (REVIEW_MAX_REVISIONS=0)');
reviewWatcher?.start();

for (const signal of ['SIGTERM', 'SIGINT'] as const) {
  process.once(signal, () => {
    clearInterval(sweepTimer);
    clearInterval(analyticsTimer);
    void googleIntake?.stop();
    void ticketIntake?.stop();
    void reviewWatcher?.stop();
    logger.info({ signal }, 'shutting down worker; finishing in-flight tasks');
    worker.shutdown();
  });
}

logger.info(
  { task_queue: config.TEMPORAL_TASK_QUEUE, namespace: config.TEMPORAL_NAMESPACE },
  'worker started',
);
try {
  await worker.run();
  logger.info('worker stopped');
} catch (err) {
  logger.fatal({ err }, 'worker crashed');
  process.exitCode = 1;
} finally {
  clearInterval(sweepTimer);
  clearInterval(analyticsTimer);
  await clientConnection.close();
  await connection.close();
  await db.destroy();
  await stopTelemetry();
}
