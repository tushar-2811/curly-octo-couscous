import { z } from 'zod';

/**
 * Environment settings shared by every backend process (web, worker, egress).
 * Each process extends this with its own fields and calls `loadConfig` once at startup.
 * A bad or missing value stops the process with a message that names every problem.
 */
export const baseEnvSchema = z.object({
  NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
  APP_ENV: z.enum(['local', 'dev', 'staging', 'prod']).default('local'),
  SERVICE_VERSION: z.string().default('0.0.0-local'),
  LOG_LEVEL: z.enum(['fatal', 'error', 'warn', 'info', 'debug', 'trace', 'silent']).default('info'),
  /** "pretty" for humans in local dev, "json" everywhere else. */
  LOG_FORMAT: z.enum(['pretty', 'json']).optional(),
  OTEL_EXPORTER_OTLP_ENDPOINT: z.url().optional(),
});

export const databaseEnvSchema = z.object({
  DATABASE_URL: z.url(),
  DATABASE_POOL_MAX: z.coerce.number().int().positive().default(10),
});

export const temporalEnvSchema = z.object({
  TEMPORAL_ADDRESS: z.string().default('localhost:7233'),
  TEMPORAL_NAMESPACE: z.string().default('default'),
});

/** Models for the message engine (Phase 2). Each is off until its key is set. */
export const aiEnvSchema = z.object({
  /** Classifies messages and drafts replies. */
  OPENAI_API_KEY: z.string().trim().optional(),
  OPENAI_MODEL: z.string().trim().min(1).default('gpt-6-luna'),
  LLM_TIMEOUT_MS: z.coerce.number().int().min(1000).max(120_000).default(20_000),
  /** Embeddings for memory search. Without it, memory is searched by words only. */
  VOYAGE_API_KEY: z.string().trim().optional(),
  VOYAGE_MODEL: z.string().trim().min(1).default('voyage-4'),
  /**
   * Ticket trackers (Jira) are connected per organization and per AI employee in the
   * dashboard, during onboarding. These only set limits.
   */
  /** Most ticket changes one employee may make in an hour. */
  TICKET_ACTIONS_PER_HOUR: z.coerce.number().int().min(1).max(500).default(20),
  /** How often ticket comments are read. */
  TICKET_POLL_SECONDS: z.coerce.number().int().min(15).max(3600).default(60),
  /**
   * Code questions: the coding agent an employee hands them to ("codex" uses
   * OPENAI_API_KEY; "off" answers without reading code).
   */
  CODE_AGENT: z.enum(['codex', 'off']).default('codex'),
  /** The Codex model; empty uses OPENAI_MODEL (Codex's own default may not be enabled for the key). */
  CODEX_MODEL: z.string().trim().optional(),
  /** Time limit for one code session (cloning and the agent). */
  CODE_SESSION_SECONDS: z.coerce.number().int().min(30).max(900).default(240),
  /** Most code sessions one employee may run in a day. */
  CODE_SESSIONS_PER_DAY: z.coerce.number().int().min(1).max(1000).default(30),
  /**
   * Ticket work (writing the code for a ticket and opening a pull request): where the
   * project's own code runs. "docker" needs Docker on the worker machine; "off" turns it off.
   */
  WORK_SANDBOX: z.enum(['docker', 'off']).default('docker'),
  /** The docker binary; empty finds it on PATH or in Docker Desktop. */
  DOCKER_PATH: z.string().trim().optional(),
  /** Time limit for one piece of ticket work, start to pull request. */
  WORK_SESSION_MINUTES: z.coerce.number().int().min(5).max(120).default(40),
  /** Time limit for installing dependencies, and for one check. */
  WORK_STEP_MINUTES: z.coerce.number().int().min(1).max(60).default(15),
  /** Most times the coding agent is sent back to fix failing checks. */
  WORK_MAX_ROUNDS: z.coerce.number().int().min(1).max(6).default(3),
  /** Most pieces of ticket work one employee may start in a day. */
  WORK_PER_DAY: z.coerce.number().int().min(1).max(100).default(5),
  /** Limits for each work container. */
  WORK_CPUS: z.coerce.number().min(0.5).max(16).default(2),
  WORK_MEMORY_MB: z.coerce.number().int().min(512).max(32768).default(4096),
  /**
   * The Docker network for installing dependencies (the only step with network). On a
   * server, use one that can reach the internet but not this machine's services or the cloud
   * metadata address (deploy/README.md sets up `aiw-work`).
   */
  WORK_NETWORK: z
    .string()
    .trim()
    .regex(/^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,62}$/, 'Use a Docker network name')
    .refine((v) => v !== 'host' && v !== 'none' && !v.startsWith('container:'), {
      message: 'Use a bridge network, not host, none or another container',
    })
    .default('bridge'),
  /** How often open pull requests are checked for review comments. */
  REVIEW_POLL_SECONDS: z.coerce.number().int().min(15).max(3600).default(60),
  /** How long reviewers must be quiet before their comments are addressed. */
  REVIEW_QUIET_MINUTES: z.coerce.number().min(0).max(120).default(2),
  /** Most rounds of changes for review comments on one pull request. */
  REVIEW_MAX_REVISIONS: z.coerce.number().int().min(0).max(20).default(5),
  /**
   * Dev evidence: the browser image for screenshots of web frontend changes, posted on the
   * ticket. A Playwright image (its tag names the version); "off" turns screenshots off.
   */
  EVIDENCE_IMAGE: z
    .string()
    .trim()
    .default('mcr.microsoft.com/playwright:v1.49.1-noble')
    .refine((v) => v === 'off' || /:v\d+\.\d+\.\d+/.test(v), {
      message:
        'Use a Playwright image whose tag names the version (…/playwright:v1.49.1-noble), or "off"',
    }),
});

/**
 * Google Workspace for AI employees: OAuth client, token encryption, and Chat intake.
 * Chat is on when the project, topic and subscription are set as well.
 */
export const googleEnvSchema = z.object({
  GOOGLE_CLIENT_ID: z.string().trim().optional(),
  GOOGLE_CLIENT_SECRET: z.string().trim().optional(),
  /** Encrypts refresh tokens at rest: 32 random bytes, base64. */
  TOKEN_ENCRYPTION_KEY: z.string().trim().optional(),
  GOOGLE_CLOUD_PROJECT: z
    .string()
    .trim()
    .regex(/^[a-z][a-z0-9-]{4,28}[a-z0-9]$/, 'Use the project ID, e.g. my-project-123456')
    .optional(),
  /** Pub/Sub topic Chat events are published to (ID within the project). */
  CHAT_EVENTS_TOPIC: z.string().trim().min(1).optional(),
  /** Pull subscription on that topic the worker reads. */
  CHAT_EVENTS_SUBSCRIPTION: z.string().trim().min(1).optional(),
});

export class ConfigError extends Error {
  constructor(
    message: string,
    public readonly issues: string[],
  ) {
    super(message);
    this.name = 'ConfigError';
  }
}

/**
 * Parse `env` with `schema`. Throws a ConfigError listing every invalid variable,
 * without echoing the values (they may be secrets).
 */
export function loadConfig<S extends z.ZodTypeAny>(
  schema: S,
  env: Record<string, string | undefined> = process.env,
): z.infer<S> {
  // An empty setting (`CHAT_EVENTS_TOPIC=` in an .env file) means "not set", like a missing
  // one, so optional settings stay off and defaults apply.
  const set = Object.fromEntries(
    Object.entries(env).filter(([, v]) => v === undefined || v.trim() !== ''),
  );
  const result = schema.safeParse(set);
  if (!result.success) {
    const issues = result.error.issues.map(
      (issue) => `${issue.path.map(String).join('.') || '(root)'}: ${issue.message}`,
    );
    throw new ConfigError(`Invalid configuration: ${issues.join('; ')}`, issues);
  }
  return result.data;
}

export { z };
