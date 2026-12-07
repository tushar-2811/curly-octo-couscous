import { execFileSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Writable } from 'node:stream';
import { createDb, createMigrator, withTenant, type Member } from '@aiw/db';
import { createLogger } from '@aiw/logger';
import { SecretBox, storeSecret, type ActorContext } from '@aiw/platform';
import { addPerson, hireEmployee, registerOrganization } from '@aiw/workforce';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { recordInbound } from '../messages';
import type {
  RichText,
  Ticket,
  TicketTransition,
  TicketUser,
  TicketWriter,
} from '../tickets/types';
import type { CodeAgent, WorkSetup, WorkTurn } from './agent';
import type { ContainerRun, WorkContainers, WorkSession } from './container';
import { LocalSandbox, type CheckoutRequest, type Sandbox } from './sandbox';
import type { CodeHostClient, NewPullRequest } from './types';
import { queueTicketWork, resumeTicketWork, runTicketWork, type WorkDeps } from './work';

const url = process.env.TEST_DATABASE_URL;
const silent = createLogger({
  service: 'test',
  destination: new Writable({ write: (_c, _e, cb) => cb() }),
});
const gitEnv = { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' };
const sh = (cwd: string, ...args: string[]) =>
  execFileSync('git', args, { cwd, env: gitEnv }).toString().trim();

/** Clones the local test origin instead of Bitbucket; pushes go there too. */
class OriginSandbox implements Sandbox {
  private readonly local = new LocalSandbox();
  constructor(private readonly bare: string) {}
  async checkout(request: CheckoutRequest) {
    const c = await this.local.checkout({ ...request, cloneUrl: `file://${this.bare}` });
    sh(c.dir, 'config', `url.file://${this.bare}.insteadOf`, request.cloneUrl);
    return c;
  }
}

class FakeContainers implements WorkContainers {
  runs: ContainerRun[] = [];
  disposed = 0;
  /** Decides each check: true passes. */
  outcome: (run: ContainerRun, n: number) => boolean = () => true;
  async available() {
    return 'fake';
  }
  async prepare() {}
  /** The registry settings each run could read, by command. */
  npmrcSeen: Record<string, string> = {};
  envSeen: Record<string, string> = {};
  output: (run: ContainerRun) => string | null = () => null;
  async run(_s: WorkSession, run: ContainerRun) {
    this.runs.push(run);
    for (const m of run.mounts ?? []) {
      if (m.target === '.npmrc') this.npmrcSeen[run.command] = readFileSync(m.source, 'utf8');
    }
    if (run.envFile) this.envSeen[run.command] = readFileSync(run.envFile, 'utf8');
    const ok = this.outcome(run, this.runs.length);
    return {
      ok,
      exitCode: ok ? 0 : 1,
      timedOut: false,
      output: this.output(run) ?? (ok ? 'fine' : `FAIL ${run.command}: expected 2, got 1`),
      durationMs: 5,
    };
  }
  async dispose() {
    this.disposed++;
  }
}

class FakeAgent implements CodeAgent {
  readonly name = 'fake';
  prompts: string[] = [];
  /** What each turn does in the checkout, and reports. */
  turn: (dir: string, n: number) => Partial<WorkTurn> = (dir) => {
    writeFileSync(join(dir, 'widget.ts'), 'export const widget = () => 2;\n');
    return { summary: '- Added the snapshot widget', done: true, files: ['widget.ts'] };
  };
  async ask(): Promise<never> {
    throw new Error('not used');
  }
  startWork(setup: WorkSetup) {
    return {
      run: async (prompt: string) => {
        this.prompts.push(prompt);
        const r = this.turn(setup.workdir, this.prompts.length);
        return {
          summary: '',
          done: true,
          question: '',
          files: [],
          model: 'fake-codex',
          usage: { input: 1000, output: 100 },
          ...r,
        };
      },
    };
  }
}

class FakeTracker implements TicketWriter {
  readonly provider = 'jira';
  readonly name = 'Jira';
  readonly site = 'x.atlassian.net';
  comments: { key: string; body: RichText }[] = [];
  moved: string[] = [];
  allows = () => true;
  keysIn = () => [];
  search = async () => [];
  recentlyUpdated = async () => [];
  listComments = async () => [];
  async getTicket(key: string): Promise<Ticket> {
    return {
      key,
      url: `https://x.atlassian.net/browse/${key}`,
      type: 'Story',
      summary: 'Snapshot widget',
      status: 'In Progress',
      statusCategory: 'In Progress',
      assignee: { id: 'acc-nova', name: 'Nova' },
      reporter: { id: 'acc-raj', name: 'Raj Kumar' },
      commenters: [],
      priority: null,
      created: null,
      updated: null,
      due: null,
      labels: [],
      parent: null,
      sprint: null,
      description: 'Show a snapshot widget on the dashboard',
      comments: [],
    };
  }
  async me(): Promise<TicketUser> {
    return { id: 'acc-nova', name: 'Nova', email: null };
  }
  async findUser(email: string) {
    return email.startsWith('mia@') ? { id: 'acc-mia', name: 'Mia Wong', email } : null;
  }
  async transitions(): Promise<TicketTransition[]> {
    return [
      { id: '41', name: 'Ready for review', to: 'Code Review' },
      { id: '31', name: 'Done', to: 'Done' },
    ];
  }
  async transition(_key: string, id: string) {
    this.moved.push(id);
  }
  async assign() {}
  async comment(key: string, body: RichText) {
    this.comments.push({ key, body });
    return { id: 'c1' };
  }
}

class FakeHost implements CodeHostClient {
  readonly host = 'bitbucket';
  opened: NewPullRequest[] = [];
  me = async () => ({ id: 'a', name: 'Nova', email: null });
  ownerExists = async () => true;
  repoAccess = async () => [];
  findPullRequest = async () => null;
  listRepos = async () => [];
  listBranches = async () => [];
  rootFiles = async () => ({ files: [], packageJson: null });
  async openPullRequest(_o: string, _r: string, pr: NewPullRequest) {
    this.opened.push(pr);
    return { id: '7', url: 'https://bitbucket.org/htds/web/pull-requests/7' };
  }
}

const text = (b: RichText) =>
  b.paragraphs
    .flat()
    .map((i) => ('text' in i ? i.text : 'mention' in i ? `@${i.mention.name}` : '\n'))
    .join('');

describe.skipIf(!url)('ticket work', () => {
  const db = createDb({ connectionString: url ?? 'postgres://unused', logger: silent });
  const run = Date.now().toString(36);
  const domain = `work-${run}.test`;
  const secrets = new SecretBox(randomBytes(32).toString('base64'));
  let origin = '';
  let bare = '';
  let admin: Member;
  let nova: Member;
  let ctx: ActorContext;
  let n = 0;
  let containers: FakeContainers;
  let agent: FakeAgent;
  let tracker: FakeTracker;
  let host: FakeHost;

  const deps = (over: Partial<WorkDeps> = {}): WorkDeps => ({
    db,
    secrets,
    sandbox: new OriginSandbox(bare),
    containers,
    agent,
    tickets: {
      forEmployee: async () => ({ toolId: 't', tracker, canAct: true, answerComments: false }),
    },
    logger: silent,
    perDay: 10,
    timeoutMs: 600_000,
    stepTimeoutMs: 60_000,
    maxRounds: 3,
    codeHost: () => host,
    ...over,
  });

  async function queue(body: string, source: 'google_chat' | 'simulated' = 'google_chat') {
    const { message } = await withTenant(db, ctx.orgId, (trx) =>
      recordInbound(trx, {
        orgId: ctx.orgId,
        employeeId: nova.id,
        source,
        externalId: `w-${run}-${++n}`,
        threadKey: null,
        spaceName: 'spaces/eng',
        spaceType: 'space',
        senderEmail: `mia@${domain}`,
        senderName: 'Mia Wong',
        subject: null,
        body,
        mentions: [],
        to: [],
        cc: [],
        sentAt: new Date(),
      }),
    );
    const r = await queueTicketWork(deps(), {
      orgId: ctx.orgId,
      employeeId: nova.id,
      messageId: message.id,
      issueKey: 'PF-1',
      request: `Mia Wong (the request): ${body}`,
      repoHints: [],
    });
    if (!('sessionId' in r)) throw new Error(r.reason);
    return { message, sessionId: r.sessionId };
  }

  beforeAll(async () => {
    const up = await createMigrator(db as never).migrateToLatest();
    if (up.error) throw up.error;
    origin = mkdtempSync(join(tmpdir(), 'aiw-wt-origin-'));
    sh(origin, 'init', '--quiet', '--initial-branch=stage');
    writeFileSync(join(origin, 'widget.ts'), 'export const widget = () => 1;\n');
    writeFileSync(
      join(origin, 'package.json'),
      JSON.stringify({ scripts: { lint: 'eslint .', test: 'vitest run' } }),
    );
    writeFileSync(join(origin, 'package-lock.json'), '{}');
    sh(origin, 'add', '.');
    sh(origin, '-c', 'user.name=T', '-c', 'user.email=t@t', 'commit', '--quiet', '-m', 'first');
    bare = `${origin}.git`;
    sh(tmpdir(), 'clone', '--quiet', '--bare', origin, bare);

    const reg = await registerOrganization(db, {
      subject: `test:work-${run}`,
      email: `owner@${domain}`,
      displayName: 'Owner',
      orgName: 'Work Co',
      domain,
      requestId: 'req-setup',
    });
    admin = reg.member;
    ctx = { orgId: reg.organization.id, actorMemberId: admin.id, requestId: 'req-test' };
    await withTenant(db, ctx.orgId, (trx) =>
      addPerson(trx, ctx, admin, {
        displayName: 'Mia Wong',
        email: `mia@${domain}`,
        title: null,
        role: 'member',
        orgUnitId: null,
        managerId: null,
      }),
    );
    nova = await withTenant(db, ctx.orgId, (trx) =>
      hireEmployee(trx, ctx, admin, {
        displayName: 'Nova',
        roleKey: 'frontend_engineer',
        title: null,
        orgUnitId: null,
        managerId: null,
        instructions: '',
        email: `nova@${domain}`,
      }),
    );
    await withTenant(db, ctx.orgId, async (trx) => {
      const integration = await trx
        .insertInto('workforce.integrations')
        .values({
          org_id: ctx.orgId,
          kind: 'git_host',
          base_url: 'https://bitbucket.org',
          settings: JSON.stringify({
            host: 'bitbucket',
            owner: 'htds',
            repos: ['web'],
            branch: 'stage',
          }),
          created_by: admin.id,
          created_at: new Date(),
          updated_at: new Date(),
        })
        .returningAll()
        .executeTakeFirstOrThrow();
      const ref = await storeSecret(trx, secrets, ctx.orgId, 'tool:git_host', 'bb-token-123');
      await trx
        .insertInto('workforce.employee_tools')
        .values({
          org_id: ctx.orgId,
          member_id: nova.id,
          integration_id: integration.id,
          kind: 'git_host',
          account_id: 'acc',
          account_name: 'Nova',
          account_email: `nova@${domain}`,
          credential_ref: ref,
          last_verified_at: new Date(),
          last_error: null,
          created_by: admin.id,
          created_at: new Date(),
          updated_at: new Date(),
        })
        .execute();
      await trx
        .insertInto('workforce.repo_setups')
        .values({
          org_id: ctx.orgId,
          integration_id: integration.id,
          repo: 'web',
          branch: 'stage',
          checked_by: nova.id,
          status: 'ready',
        })
        .execute();
    });
  });
  afterAll(async () => {
    rmSync(origin, { recursive: true, force: true });
    rmSync(bare, { recursive: true, force: true });
    await db.destroy();
  });

  it('writes the code, fixes failing checks, and opens a pull request on its own branch', async () => {
    containers = new FakeContainers();
    agent = new FakeAgent();
    tracker = new FakeTracker();
    host = new FakeHost();
    // The tests fail once after the first change, then pass.
    let testRuns = 0;
    containers.outcome = (r) => (r.command === 'npm run test' ? ++testRuns !== 2 : true);
    const { message, sessionId } = await queue('@Nova can you do PF-1?');

    const out = await runTicketWork(deps(), { orgId: ctx.orgId, sessionId });
    expect(out).toMatchObject({
      status: 'done',
      prUrl: 'https://bitbucket.org/htds/web/pull-requests/7',
      messageId: message.id,
      notify: true,
    });
    // Install with network, then checks without it: before the change, and twice after.
    expect(containers.runs.map((r) => `${r.command}${r.network ? ' (net)' : ''}`)).toEqual([
      'npm ci --no-audit --no-fund (net)',
      'npm run lint',
      'npm run test',
      'npm run lint',
      'npm run test',
      'npm run lint',
      'npm run test',
    ]);
    expect(agent.prompts).toHaveLength(2);
    expect(agent.prompts[0]).toContain('working on ticket PF-1 in the htds/web repository');
    expect(agent.prompts[0]).toContain('on a new branch from stage');
    expect(agent.prompts[1]).toContain('FAIL npm run test: expected 2, got 1');
    expect(containers.disposed).toBe(1);

    // Its own branch, from stage, with its commit; stage untouched.
    const head = sh(bare, 'rev-parse', 'refs/heads/feature/PF-1-nova');
    expect(sh(bare, 'log', '-1', '--format=%an <%ae>|%s', head)).toBe(
      `Nova <nova@${domain}>|PF-1: Snapshot widget`,
    );
    expect(sh(bare, 'show', `${head}:widget.ts`)).toBe('export const widget = () => 2;');
    expect(sh(bare, 'rev-parse', 'refs/heads/stage')).not.toBe(head);
    expect(host.opened[0]).toMatchObject({
      title: 'PF-1: Snapshot widget',
      source: 'feature/PF-1-nova',
      destination: 'stage',
    });
    expect(host.opened[0]!.description).toContain('- passed: `npm run test`');
    expect(host.opened[0]!.description).toContain('asked by Mia Wong');

    // The ticket to review, a comment @mentioning the asker and the reporter, the conversation told.
    expect(tracker.moved).toEqual(['41']);
    const comment = text(tracker.comments[0]!.body);
    expect(comment).toContain('@Mia Wong @Raj Kumar I opened a pull request for this ticket');
    expect(comment).not.toContain('@Nova');
    const session = await withTenant(db, ctx.orgId, (trx) =>
      trx
        .selectFrom('conversations.code_sessions')
        .selectAll()
        .where('id', '=', sessionId)
        .executeTakeFirstOrThrow(),
    );
    expect(session).toMatchObject({
      status: 'done',
      base_branch: 'stage',
      work_branch: 'feature/PF-1-nova',
      pr_url: 'https://bitbucket.org/htds/web/pull-requests/7',
      rounds: 2,
      commit_sha: head,
      input_tokens: 2000,
    });
    expect(session.checks.map((c) => c.ok)).toEqual([true, true]);
    const update = await withTenant(db, ctx.orgId, (trx) =>
      trx
        .selectFrom('conversations.outbound_messages')
        .selectAll()
        .where('in_reply_to', '=', message.id)
        .executeTakeFirstOrThrow(),
    );
    expect(update).toMatchObject({ kind: 'update', status: 'queued' });
    expect(update.body).toContain(
      'PF-1 is ready for review: https://bitbucket.org/htds/web/pull-requests/7',
    );
    const audit = await withTenant(db, ctx.orgId, (trx) =>
      trx
        .selectFrom('platform.audit_logs')
        .select('action')
        .where('actor_member_id', '=', nova.id)
        .execute(),
    );
    expect(audit.map((a) => a.action)).toContain('code.pr_opened');

    // Run again (a retried workflow): nothing is done twice.
    const again = await runTicketWork(deps(), { orgId: ctx.orgId, sessionId });
    expect(again).toMatchObject({ status: 'done', notify: false });
    expect(host.opened).toHaveLength(1);
  });

  it('does not require a check that already failed before the change', async () => {
    containers = new FakeContainers();
    agent = new FakeAgent();
    tracker = new FakeTracker();
    host = new FakeHost();
    containers.outcome = (r) => r.command !== 'npm run lint';
    const { sessionId } = await queue('@Nova please fix PF-1');
    const out = await runTicketWork(deps(), { orgId: ctx.orgId, sessionId });
    expect(out.status).toBe('done');
    // Lint ran once (before), then only the tests.
    expect(containers.runs.filter((r) => r.command === 'npm run lint')).toHaveLength(1);
    expect(host.opened[0]!.description).toContain(
      'already failing before this change, so not required: lint',
    );
  });

  it('asks instead of guessing, and gives up after failing checks without pushing', async () => {
    containers = new FakeContainers();
    tracker = new FakeTracker();
    host = new FakeHost();
    agent = new FakeAgent();
    agent.turn = () => ({
      done: false,
      question: 'Which dashboard: admin or customer?',
      summary: '',
    });
    const asked = await queue('@Nova can you do PF-1?');
    const r1 = await runTicketWork(deps(), { orgId: ctx.orgId, sessionId: asked.sessionId });
    expect(r1.status).toBe('needs_input');
    expect(text(tracker.comments[0]!.body)).toContain('Which dashboard: admin or customer?');
    expect(text(tracker.comments[0]!.body)).toContain('I will carry on');
    expect(tracker.moved).toEqual([]);

    agent = new FakeAgent();
    containers = new FakeContainers();
    // Passing before the change (install, lint, test), failing after every change.
    containers.outcome = (r, i) => i <= 3 || r.command !== 'npm run test';
    const broken = await queue('@Nova can you do PF-1 now?');
    const before = sh(
      bare,
      'for-each-ref',
      '--format=%(objectname)',
      'refs/heads/feature/PF-1-nova',
    );
    const r2 = await runTicketWork(deps(), { orgId: ctx.orgId, sessionId: broken.sessionId });
    expect(r2.status).toBe('failed');
    expect(agent.prompts).toHaveLength(3);
    expect(host.opened).toEqual([]);
    expect(sh(bare, 'for-each-ref', '--format=%(objectname)', 'refs/heads/feature/PF-1-nova')).toBe(
      before,
    );
    const session = await withTenant(db, ctx.orgId, (trx) =>
      trx
        .selectFrom('conversations.code_sessions')
        .selectAll()
        .where('id', '=', broken.sessionId)
        .executeTakeFirstOrThrow(),
    );
    expect(session.status).toBe('failed');
    expect(session.error).toContain('the checks still failed after 3 attempts (test)');
    expect(text(tracker.comments.at(-1)!.body)).toContain('I could not finish PF-1');
  });

  it('waits for an answer to its question, then carries on with it to a pull request', async () => {
    containers = new FakeContainers();
    tracker = new FakeTracker();
    host = new FakeHost();
    agent = new FakeAgent();
    agent.turn = () => ({
      done: false,
      question: 'Which dashboard: admin or customer?',
      summary: '',
    });
    const asked = await queue('@Nova can you do PF-1 for the dashboard?');
    expect(
      (await runTicketWork(deps(), { orgId: ctx.orgId, sessionId: asked.sessionId })).status,
    ).toBe('needs_input');
    const row = (id: string) =>
      withTenant(db, ctx.orgId, (trx) =>
        trx
          .selectFrom('conversations.code_sessions')
          .selectAll()
          .where('id', '=', id)
          .executeTakeFirstOrThrow(),
      );
    expect(await row(asked.sessionId)).toMatchObject({
      status: 'waiting',
      question: 'Which dashboard: admin or customer?',
    });
    // The update in the conversation asks it, and says how to answer.
    const update = await withTenant(db, ctx.orgId, (trx) =>
      trx
        .selectFrom('conversations.outbound_messages')
        .select('body')
        .where('in_reply_to', '=', asked.message.id)
        .executeTakeFirstOrThrow(),
    );
    expect(update.body).toContain('Which dashboard: admin or customer?');
    expect(update.body).toContain('Reply here and I will carry on.');

    // Mia answers in the same conversation: a new session carries on, with the answer.
    const { message: answer } = await withTenant(db, ctx.orgId, (trx) =>
      recordInbound(trx, {
        orgId: ctx.orgId,
        employeeId: nova.id,
        source: 'google_chat',
        externalId: `w-${run}-answer`,
        threadKey: null,
        spaceName: 'spaces/eng',
        spaceType: 'space',
        senderEmail: `mia@${domain}`,
        senderName: 'Mia Wong',
        subject: null,
        body: 'The customer dashboard',
        mentions: [],
        to: [],
        cc: [],
        sentAt: new Date(),
      }),
    );
    const resumed = await resumeTicketWork(deps(), {
      orgId: ctx.orgId,
      employeeId: nova.id,
      message: answer,
      ticketKey: null,
    });
    expect(resumed).toMatchObject({
      issueKey: 'PF-1',
      question: 'Which dashboard: admin or customer?',
    });
    expect(await row(asked.sessionId)).toMatchObject({
      status: 'resumed',
      continued_by: resumed!.sessionId,
    });
    const next = await row(resumed!.sessionId);
    expect(next).toMatchObject({ status: 'queued', continues: asked.sessionId, repo: 'web' });
    expect(next.request).toContain('You asked: Which dashboard: admin or customer?');
    expect(next.request).toContain('Mia Wong answered: The customer dashboard');
    // A second answer finds nothing waiting.
    expect(
      await resumeTicketWork(deps(), {
        orgId: ctx.orgId,
        employeeId: nova.id,
        message: answer,
        ticketKey: 'PF-1',
      }),
    ).toBeNull();

    agent = new FakeAgent();
    const done = await runTicketWork(deps(), { orgId: ctx.orgId, sessionId: resumed!.sessionId });
    expect(done).toMatchObject({ status: 'done', messageId: answer.id });
    expect(agent.prompts[0]).toContain('Mia Wong answered: The customer dashboard');
    expect(host.opened).toHaveLength(1);
  });

  it('uses the private registry settings for the install only, and never shows the token', async () => {
    const token = 'ghp_registrytoken1234567890';
    await withTenant(db, ctx.orgId, async (trx) => {
      const ref = await storeSecret(
        trx,
        secrets,
        ctx.orgId,
        'repo:file',
        `@acme:registry=https://npm.pkg.github.com/\n//npm.pkg.github.com/:_authToken=${token}\n`,
      );
      const env = await storeSecret(trx, secrets, ctx.orgId, 'repo:env', 'test-api-value-42');
      await trx
        .updateTable('workforce.repo_setups')
        .set({
          secrets: JSON.stringify([
            { name: '.npmrc', kind: 'file', use: 'install', ref, updated_at: '' },
            { name: 'API_URL', kind: 'env', use: 'all', ref: env, updated_at: '' },
          ]),
        })
        .where('repo', '=', 'web')
        .execute();
    });
    containers = new FakeContainers();
    agent = new FakeAgent();
    tracker = new FakeTracker();
    host = new FakeHost();
    containers.outcome = (r) => !r.command.startsWith('npm ci');
    containers.output = (r) => (r.command.startsWith('npm ci') ? `401 for token ${token}` : null);
    const { sessionId } = await queue('@Nova can you do PF-1 please?');
    const out = await runTicketWork(deps(), { orgId: ctx.orgId, sessionId });
    expect(out.status).toBe('failed');
    // Mounted for the install only, with npm told to fetch through the registries it names.
    const install = containers.runs[0]!;
    expect(install.network).toBe(true);
    expect(containers.npmrcSeen[install.command]).toContain(`_authToken=${token}`);
    expect(containers.npmrcSeen[install.command]).toContain('replace-registry-host=always');
    expect(install.mounts!.every((m) => !existsSync(m.source))).toBe(true);
    // The checks get the "install and checks" setting, never the install-only file.
    expect(
      containers.runs.slice(1).every((r) => !r.mounts?.some((m) => m.target === '.npmrc')),
    ).toBe(true);
    expect(containers.envSeen[install.command]).toBe('API_URL=test-api-value-42\n');
    const session = await withTenant(db, ctx.orgId, (trx) =>
      trx
        .selectFrom('conversations.code_sessions')
        .selectAll()
        .where('id', '=', sessionId)
        .executeTakeFirstOrThrow(),
    );
    expect(session.checks[0]!.output).toBe('401 for token ***');
    expect(JSON.stringify(session)).not.toContain(token);
    expect(JSON.stringify(tracker.comments)).not.toContain(token);
  });

  it('only starts in a repository whose setup is ready', async () => {
    await withTenant(db, ctx.orgId, (trx) =>
      trx
        .updateTable('workforce.repo_setups')
        .set({
          status: 'needs_setup',
          findings: JSON.stringify([
            { level: 'error', code: 'install_failed', message: 'The registry refused the token.' },
          ]),
        })
        .where('repo', '=', 'web')
        .execute(),
    );
    const { message } = await withTenant(db, ctx.orgId, (trx) =>
      recordInbound(trx, {
        orgId: ctx.orgId,
        employeeId: nova.id,
        source: 'google_chat',
        externalId: `w-${run}-notready`,
        threadKey: null,
        spaceName: 'spaces/eng',
        spaceType: 'space',
        senderEmail: `mia@${domain}`,
        senderName: 'Mia Wong',
        subject: null,
        body: 'do PF-3',
        mentions: [],
        to: [],
        cc: [],
        sentAt: new Date(),
      }),
    );
    const r = await queueTicketWork(deps(), {
      orgId: ctx.orgId,
      employeeId: nova.id,
      messageId: message.id,
      issueKey: 'PF-3',
      request: 'do PF-3',
      repoHints: [],
    });
    expect(r).toEqual({
      reason: 'web still needs setup before you can work in it: The registry refused the token.',
    });
    await withTenant(db, ctx.orgId, (trx) =>
      trx
        .updateTable('workforce.repo_setups')
        .set({ status: 'ready' })
        .where('repo', '=', 'web')
        .execute(),
    );
  });

  it('stops at the daily limit', async () => {
    const { message } = await withTenant(db, ctx.orgId, (trx) =>
      recordInbound(trx, {
        orgId: ctx.orgId,
        employeeId: nova.id,
        source: 'google_chat',
        externalId: `w-${run}-limit`,
        threadKey: null,
        spaceName: 'spaces/eng',
        spaceType: 'space',
        senderEmail: `mia@${domain}`,
        senderName: 'Mia Wong',
        subject: null,
        body: 'one more',
        mentions: [],
        to: [],
        cc: [],
        sentAt: new Date(),
      }),
    );
    const r = await queueTicketWork(deps({ perDay: 2 }), {
      orgId: ctx.orgId,
      employeeId: nova.id,
      messageId: message.id,
      issueKey: 'PF-2',
      request: 'one more',
      repoHints: [],
    });
    expect(r).toEqual({ reason: 'you reached your limit of 2 pieces of ticket work a day' });
  });
});
