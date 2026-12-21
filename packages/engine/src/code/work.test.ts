import { execFileSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Writable } from 'node:stream';
import { createDb, createMigrator, withTenant, type Member } from '@aiw/db';
import { createLogger } from '@aiw/logger';
import { SecretBox, storeSecret, type ActorContext } from '@aiw/platform';
import { addPerson, hireEmployee, registerOrganization } from '@aiw/workforce';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { recordInbound } from '../messages';
import { listTasks } from '../tasks';
import type {
  RichText,
  Ticket,
  TicketTransition,
  TicketUser,
  TicketWriter,
} from '../tickets/types';
import type { CodeAgent, WorkSetup, WorkTurn } from './agent';
import {
  ContainerError,
  type ContainerRun,
  type ServiceRun,
  type WorkContainers,
  type WorkSession,
} from './container';
import { LocalSandbox, type CheckoutRequest, type Sandbox } from './sandbox';
import { checkPullRequest, type ReviewDeps } from './reviews';
import type { CodeHostClient, NewPullRequest, PullRequestComment, PullRequestState } from './types';
import {
  claimWorkSlot,
  queueTicketWork,
  resumeTicketWork,
  runTicketWork,
  type WorkDeps,
} from './work';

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
  /** Test services started, and which ones should fail to start. */
  services: ServiceRun[] = [];
  failService: string | null = null;
  async startService(_s: WorkSession, service: ServiceRun) {
    if (service.key === this.failService) {
      throw new ContainerError('failed', `${service.label} for the tests didn't start: it stopped`);
    }
    this.services.push(service);
    return {
      name: `svc-${service.key}`,
      logs: async () => '',
      stop: async () => undefined,
    };
  }
  /** The registry settings each run could read, by command. */
  npmrcSeen: Record<string, string> = {};
  envSeen: Record<string, string> = {};
  output: (run: ContainerRun) => string | null = () => null;
  /** Apps started for screenshots, and what the browser finds. */
  started: ContainerRun[] = [];
  stopped = 0;
  browser: 'ok' | 'no_server' = 'ok';
  /** The settings file each started app and each browser could read. */
  envFiles: Record<string, string> = {};
  async start(_s: WorkSession, run: ContainerRun) {
    this.started.push(run);
    if (run.envFile)
      this.envFiles[`app-${this.started.length}`] = readFileSync(run.envFile, 'utf8');
    return {
      name: `app-${this.started.length}`,
      logs: async () => 'Error: Cannot find module next',
      stop: async () => void this.stopped++,
    };
  }
  async run(_s: WorkSession, run: ContainerRun) {
    this.runs.push(run);
    if (run.command === 'node /aiw/shoot.mjs') {
      if (run.envFile) this.envFiles.browser = readFileSync(run.envFile, 'utf8');
      // The browser: a picture per page, as Playwright would leave them.
      const out = run.outputs![0]!.source;
      const pages = JSON.parse(
        run.env!.find((e) => e.startsWith('AIW_PAGES='))!.slice('AIW_PAGES='.length),
      ) as string[];
      const login = run.env!.some((e) => e.startsWith('AIW_LOGIN_PATH=')) ? { ok: true } : null;
      if (this.browser === 'no_server') {
        writeFileSync(join(out, 'results.json'), JSON.stringify({ error: 'no_server' }));
      } else {
        const results = pages.map((page, i) => {
          writeFileSync(join(out, `shot-${i + 1}.png`), `png of ${page}`);
          return {
            page,
            file: `shot-${i + 1}.png`,
            finalPath: page === '/account' ? '/login' : page,
            status: 200,
          };
        });
        writeFileSync(join(out, 'results.json'), JSON.stringify({ port: 3000, results, login }));
      }
      return { ok: true, exitCode: 0, timedOut: false, output: '', durationMs: 5 };
    }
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
  /** How each work thread was started. */
  setups: WorkSetup[] = [];
  /** What each turn does in the checkout, and reports. */
  turn: (dir: string, n: number) => Partial<WorkTurn> = (dir) => {
    writeFileSync(join(dir, 'widget.ts'), 'export const widget = () => 2;\n');
    return { summary: '- Added the snapshot widget', done: true, files: ['widget.ts'] };
  };
  async ask(): Promise<never> {
    throw new Error('not used');
  }
  startWork(setup: WorkSetup) {
    this.setups.push(setup);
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
  description = 'Show a snapshot widget on the dashboard';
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
      description: this.description,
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
  evidence: { key: string; wiki: string; pictures: { name: string; data: string }[] }[] = [];
  async commentWithPictures(key: string, wiki: string, pictures: { name: string; data: Buffer }[]) {
    this.evidence.push({
      key,
      wiki,
      pictures: pictures.map((p) => ({ name: p.name, data: p.data.toString() })),
    });
    return { id: 'e1' };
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
  nextPr = '7';
  async openPullRequest(_o: string, _r: string, pr: NewPullRequest) {
    this.opened.push(pr);
    return { id: this.nextPr, url: `https://bitbucket.org/htds/web/pull-requests/${this.nextPr}` };
  }
  state: PullRequestState = 'open';
  comments: PullRequestComment[] = [];
  replies: string[] = [];
  pullRequestState = async () => this.state;
  async pullRequestComments(_o: string, _r: string, _id: string, since: Date) {
    return this.comments.filter((c) => new Date(c.createdAt) > since);
  }
  async commentOnPullRequest(_o: string, _r: string, _id: string, body: string) {
    this.replies.push(body);
    this.comments.push(comment(`own${this.replies.length}`, body, new Date(), 'nova'));
  }
}

const comment = (
  id: string,
  body: string,
  at: Date,
  author = 'raj',
  where: { path?: string; line?: number } = {},
): PullRequestComment => ({
  id,
  authorId: author === 'nova' ? 'a' : `id-${author}`,
  author,
  mention: `@${author}`,
  body,
  path: where.path ?? null,
  line: where.line ?? null,
  review: null,
  createdAt: at.toISOString(),
});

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
    perDay: 50,
    timeoutMs: 600_000,
    stepTimeoutMs: 60_000,
    maxRounds: 3,
    codeHost: () => host,
    ...over,
  });

  /** New work on PF-1 (fresh: earlier tests' pull requests for it are set aside). */
  async function queue(
    body: string,
    source: 'google_chat' | 'simulated' = 'google_chat',
    fresh = true,
    issueKey = 'PF-1',
  ) {
    if (fresh) {
      await withTenant(db, ctx.orgId, (trx) =>
        trx
          .updateTable('conversations.pull_requests')
          .set({ issue_key: null })
          .where('issue_key', '=', 'PF-1')
          .execute(),
      );
    }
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
      issueKey,
      request: `Mia Wong (the request): ${body}`,
      repoHints: [],
    });
    if (!('sessionId' in r)) throw new Error(r.reason);
    return {
      message,
      sessionId: r.sessionId,
      afterCurrent: r.afterCurrent ?? false,
      joined: r.joined ?? false,
      ...(r.behind ? { behind: r.behind } : {}),
    };
  }

  beforeAll(async () => {
    const up = await createMigrator(db as never).migrateToLatest();
    if (up.error) throw up.error;
    origin = mkdtempSync(join(tmpdir(), 'aiw-wt-origin-'));
    sh(origin, 'init', '--quiet', '--initial-branch=stage');
    writeFileSync(join(origin, 'widget.ts'), 'export const widget = () => 1;\n');
    writeFileSync(
      join(origin, 'package.json'),
      JSON.stringify({ scripts: { dev: 'next dev', lint: 'eslint .', test: 'vitest run' } }),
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
      await trx
        .insertInto('workforce.employee_repos')
        .values({ org_id: ctx.orgId, member_id: nova.id, repo: 'web' })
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
    expect(host.opened[0]!.description).toContain('(AI employee) for Mia Wong');

    // The ticket to review, a comment @mentioning the asker and the reporter, the conversation told.
    expect(tracker.moved).toEqual(['41']);
    const comment = text(tracker.comments[0]!.body);
    expect(comment).toMatch(/^@Mia Wong @Raj Kumar \S/);
    expect(comment).toContain('What I changed:');
    expect(comment).toContain('Checks passed (');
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
    expect(update.body).toContain('PF-1');
    expect(update.body).toContain('https://bitbucket.org/htds/web/pull-requests/7');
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

  it('does not start work while the organization is paused', async () => {
    containers = new FakeContainers();
    agent = new FakeAgent();
    tracker = new FakeTracker();
    host = new FakeHost();
    const { sessionId } = await queue('@Nova please fix PF-1');
    const setPaused = (at: Date | null) =>
      db
        .updateTable('workforce.organizations')
        .set({ ai_paused_at: at, ai_paused_reason: at ? 'beta check' : null })
        .where('id', '=', ctx.orgId)
        .execute();
    await setPaused(new Date());
    try {
      const out = await runTicketWork(deps(), { orgId: ctx.orgId, sessionId });
      expect(out).toMatchObject({ status: 'failed', prUrl: null });
      expect(containers.runs).toHaveLength(0);
      const row = await withTenant(db, ctx.orgId, (trx) =>
        trx
          .selectFrom('conversations.code_sessions')
          .select(['status', 'error'])
          .where('id', '=', sessionId)
          .executeTakeFirstOrThrow(),
      );
      expect(row).toEqual({
        status: 'failed',
        error: 'AI work is paused for this organization (beta check)',
      });
    } finally {
      await setPaused(null);
    }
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

  it('runs the checks a change adds, and updates its open pull request when the work is redone', async () => {
    containers = new FakeContainers();
    agent = new FakeAgent();
    tracker = new FakeTracker();
    host = new FakeHost();
    // The change adds a typecheck script; it fails the first time.
    agent.turn = (dir, n) => {
      const pkg = JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8'));
      pkg.scripts.typecheck = 'tsc --noEmit';
      writeFileSync(join(dir, 'package.json'), JSON.stringify(pkg));
      writeFileSync(join(dir, 'widget.ts'), `export const widget = () => ${n};\n`);
      return { summary: '- Added the snapshot widget', done: true, files: ['widget.ts'] };
    };
    let typechecks = 0;
    containers.outcome = (r) => r.command !== 'npm run typecheck' || ++typechecks > 1;
    // The ticket already has an open pull request on its branch (asked again).
    const updated: { id: string; title: string; description: string }[] = [];
    host.findPullRequest = async () =>
      ({ id: '5', url: 'https://bitbucket.org/htds/web/pull-requests/5' }) as never;
    (host as CodeHostClient).updatePullRequest = async (_o, _r, id, pr) => {
      updated.push({ id, ...pr });
    };
    const { sessionId } = await queue('@Nova please fix PF-1');
    const out = await runTicketWork(deps(), { orgId: ctx.orgId, sessionId });
    expect(out).toMatchObject({
      status: 'done',
      prUrl: 'https://bitbucket.org/htds/web/pull-requests/5',
    });
    // Not there before the change, so it ran after each round and had to pass.
    expect(containers.runs.filter((r) => r.command === 'npm run typecheck')).toHaveLength(2);
    expect(agent.prompts).toHaveLength(2);
    expect(host.opened).toEqual([]);
    expect(updated).toHaveLength(1);
    expect(updated[0]!.id).toBe('5');
    expect(updated[0]!.description).toContain('typecheck');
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
    expect(text(tracker.comments[0]!.body)).toContain("I'll carry on");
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
    expect(session.error).toContain('the checks were still failing after 3 tries (test)');
    expect(text(tracker.comments.at(-1)!.body)).toContain("I couldn't finish PF-1");
  });

  it('gives the checks throwaway test databases, and stops when one does not start', async () => {
    const setServices = (services: string[] | null) =>
      withTenant(db, ctx.orgId, (trx) =>
        trx
          .updateTable('workforce.repo_setups')
          .set({ overrides: JSON.stringify(services ? { services } : {}) })
          .where('repo', '=', 'web')
          .execute(),
      );
    await setServices(['postgres', 'redis']);
    try {
      containers = new FakeContainers();
      agent = new FakeAgent();
      tracker = new FakeTracker();
      host = new FakeHost();
      const { sessionId } = await queue('@Nova can you do PF-1?');
      const out = await runTicketWork(deps(), { orgId: ctx.orgId, sessionId });
      expect(out.status).toBe('done');
      // Postgres first; Redis joins its localhost, which has no way out.
      expect(containers.services.map((x) => [x.key, x.joinNetworkOf ?? null])).toEqual([
        ['postgres', null],
        ['redis', 'svc-postgres'],
      ]);
      expect(containers.services[0]!.dataDir).toBe('/var/lib/postgresql/data');
      // Every check shares that localhost and gets the URLs; installing does not.
      const install = containers.runs.find((r) => r.network)!;
      expect(install.joinNetworkOf).toBeUndefined();
      const checks = containers.runs.filter((r) => !r.network);
      expect(checks.length).toBeGreaterThan(0);
      for (const c of checks) {
        expect(c.joinNetworkOf).toBe('svc-postgres');
        expect(c.env).toContain('DATABASE_URL=postgres://test:test@127.0.0.1:5432/test');
        expect(c.env).toContain('REDIS_URL=redis://127.0.0.1:6379');
      }
      expect(host.opened[0]!.description).toContain(
        'with a throwaway Postgres 16 and Redis 7 for the tests',
      );

      // Redis does not start: nothing is changed or pushed, and the ticket says why.
      containers = new FakeContainers();
      containers.failService = 'redis';
      agent = new FakeAgent();
      tracker = new FakeTracker();
      host = new FakeHost();
      const again = await queue('@Nova can you do PF-1 again?');
      const failed = await runTicketWork(deps(), { orgId: ctx.orgId, sessionId: again.sessionId });
      expect(failed.status).toBe('failed');
      expect(agent.prompts).toHaveLength(0);
      expect(host.opened).toEqual([]);
      expect(text(tracker.comments.at(-1)!.body)).toContain(
        "I couldn't finish PF-1: Redis 7 for the tests didn't start: it stopped.",
      );
    } finally {
      await setServices(null);
    }
  });

  it('works as a backend engineer: backend rules, and a test report as the dev evidence', async () => {
    const setRole = (role: string) =>
      withTenant(db, ctx.orgId, (trx) =>
        trx
          .updateTable('workforce.ai_profiles')
          .set({ role_key: role })
          .where('member_id', '=', nova.id)
          .execute(),
      );
    await setRole('backend_engineer');
    try {
      containers = new FakeContainers();
      agent = new FakeAgent();
      tracker = new FakeTracker();
      host = new FakeHost();
      agent.turn = (dir) => {
        writeFileSync(join(dir, 'widget.ts'), 'export const widget = () => 2;\n');
        writeFileSync(join(dir, 'widget.test.ts'), "test('widget', () => {});\n");
        return {
          summary: '- Orders now accept a note',
          done: true,
          files: ['widget.ts', 'widget.test.ts'],
          api: [
            {
              endpoint: 'POST /orders',
              change: 'accepts a note',
              example_request: '{ "note": "leave at the door" }',
              example_response: '{ "id": 1, "note": "leave at the door" }',
            },
          ],
        };
      };
      const { sessionId } = await queue('@Nova can you do PF-1?');
      const out = await runTicketWork(deps(), { orgId: ctx.orgId, sessionId });
      expect(out.status).toBe('done');
      // Backend rules, not a frontend's.
      expect(agent.prompts[0]).toContain('Tests are the proof for a backend change');
      expect(agent.prompts[0]).toContain('In api, list each HTTP endpoint');
      expect(agent.prompts[0]).not.toContain('Designs:');
      expect(agent.prompts[0]).toContain('Keep APIs backward compatible');
      // The report on the ticket: checks, the test file, the API change with its example.
      expect(tracker.evidence).toHaveLength(1);
      const { wiki, pictures } = tracker.evidence[0]!;
      expect(pictures).toEqual([]);
      expect(wiki).toMatch(/^h3\. dev evidence/);
      expect(wiki).toContain('*Checks:* {{lint}}, {{test}} passed.');
      expect(wiki).toContain('* {{widget.test.ts}} (+1 -0)');
      expect(wiki).toContain('* {{POST /orders}}: accepts a note');
      expect(wiki).toContain(
        '{code:title=Request (from the tests)}\n{ "note": "leave at the door" }',
      );
      expect(text(tracker.comments.at(-1)!.body)).toContain(
        'The tests and API changes are in the dev evidence comment.',
      );
    } finally {
      await setRole('frontend_engineer');
    }
  });

  it('sends a migration that could lose data back to the agent, and pushes the additive one', async () => {
    containers = new FakeContainers();
    agent = new FakeAgent();
    tracker = new FakeTracker();
    host = new FakeHost();
    agent.turn = (dir, n) => {
      mkdirSync(join(dir, 'migrations'), { recursive: true });
      writeFileSync(
        join(dir, 'migrations', '0002_orders.sql'),
        n === 1
          ? 'ALTER TABLE orders DROP COLUMN note;\n'
          : 'ALTER TABLE orders ADD COLUMN note_v2 text;\n',
      );
      return { summary: '- Moved order notes to a new column', done: true };
    };
    const { sessionId } = await queue('@Nova can you do PF-1?');
    const out = await runTicketWork(deps(), { orgId: ctx.orgId, sessionId });
    expect(out.status).toBe('done');
    expect(agent.prompts).toHaveLength(2);
    expect(agent.prompts[0]).toContain('A migration guard checks this');
    expect(agent.prompts[1]).toContain('migrations/0002_orders.sql: drops a column');
    expect(agent.prompts[1]).toContain('Only additive, backward-compatible migrations');
    expect(host.opened[0]!.description).toContain('- passed: `additive migrations only`');
    expect(text(tracker.comments[0]!.body)).toContain('migration guard');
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
    expect(update.body).toContain("Reply here and I'll carry on.");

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

  it('addresses review comments on its pull request, on the same branch, and replies there', async () => {
    containers = new FakeContainers();
    agent = new FakeAgent();
    tracker = new FakeTracker();
    host = new FakeHost();
    host.nextPr = '50';
    const { sessionId } = await queue('@Nova please do PF-1');
    expect(await runTicketWork(deps(), { orgId: ctx.orgId, sessionId })).toMatchObject({
      status: 'done',
    });
    const pr = await withTenant(db, ctx.orgId, (trx) =>
      trx
        .selectFrom('conversations.pull_requests')
        .selectAll()
        .where('number', '=', '50')
        .executeTakeFirstOrThrow(),
    );
    expect(pr).toMatchObject({ state: 'open', branch: 'feature/PF-1-nova', base_branch: 'stage' });
    const opened = sh(bare, 'rev-parse', 'refs/heads/feature/PF-1-nova');

    const reviews = (over: Partial<ReviewDeps> = {}): ReviewDeps => ({
      db,
      secrets,
      logger: silent,
      quietMs: 120_000,
      maxRevisions: 3,
      codeHost: () => host,
      ...over,
    });
    const t0 = Date.now() + 1000;
    const at = (s: number) => new Date(t0 + s * 1000);
    host.comments = [
      comment('l1', 'This should return 3', at(0), 'raj', { path: 'widget.ts', line: 1 }),
      // A deploy preview bot's notice is not a review: never a revision of its own.
      {
        ...comment('c1', '[vc]: #abc The latest updates on your projects.', at(2), 'vercel[bot]'),
        bot: true,
      },
      comment('c2', 'LGTM otherwise', at(5), 'mia'),
      comment('c3', 'LGTM', at(6), 'mia'),
    ];
    const check = (s: number, over: Partial<ReviewDeps> = {}) =>
      checkPullRequest(reviews(over), { orgId: ctx.orgId, pullRequestId: pr.id, now: at(s) });

    // Reviewers may still be commenting: it waits for them to be quiet.
    expect(await check(30)).toEqual({ action: 'none', why: 'reviewers still commenting' });
    const queued = await check(300);
    expect(queued).toMatchObject({ action: 'revise', comments: 2 });
    if (queued.action !== 'revise') throw new Error('no revision');
    // One revision at a time, and the same comments are never read twice.
    host.comments.push(comment('c4', 'Also rename it please', at(310)));
    expect(await check(600)).toEqual({ action: 'none', why: 'a revision is running' });

    agent.turn = (dir) => {
      writeFileSync(join(dir, 'widget.ts'), 'export const widget = () => 3;\n');
      return {
        summary: '- `widget` now returns 3, as Raj asked',
        done: true,
        files: ['widget.ts'],
      };
    };
    // These comments came from a QA report: once the fix is pushed, QA tests it again.
    const qaRun = await withTenant(db, ctx.orgId, async (trx) => {
      const asked = await trx
        .selectFrom('conversations.code_sessions')
        .select('message_id')
        .where('id', '=', queued.sessionId)
        .executeTakeFirstOrThrow();
      const qa = await trx
        .insertInto('conversations.code_sessions')
        .values({
          org_id: ctx.orgId,
          employee_id: nova.id,
          message_id: asked.message_id,
          kind: 'change',
          host: 'bitbucket',
          repo: 'qa-only',
          agent: 'codex',
          status: 'done',
          issue_key: 'PF-1',
          created_at: new Date(),
          updated_at: new Date(),
        })
        .returning('id')
        .executeTakeFirstOrThrow();
      await trx
        .updateTable('conversations.code_sessions')
        .set({ qa_for: qa.id })
        .where('id', '=', queued.sessionId)
        .execute();
      return qa.id;
    });
    const out = await runTicketWork(deps(), { orgId: ctx.orgId, sessionId: queued.sessionId });
    expect(out).toMatchObject({ status: 'done', prUrl: pr.url, notify: false });
    expect(out.followUps).toHaveLength(1);
    const retest = await withTenant(db, ctx.orgId, (trx) =>
      trx
        .selectFrom('conversations.code_sessions')
        .select(['status', 'continues', 'request'])
        .where('id', '=', out.followUps![0]!)
        .executeTakeFirstOrThrow(),
    );
    expect(retest).toMatchObject({ status: 'queued', continues: qaRun });
    expect(retest.request).toContain('Test PF-1 again: Nova pushed fixes');
    // The stand-in QA run and its retest are gone again; they aren't part of the ticket's work.
    await db
      .deleteFrom('conversations.code_sessions')
      .where('id', '=', out.followUps![0]!)
      .execute();
    await db
      .updateTable('conversations.code_sessions')
      .set({ qa_for: null })
      .where('id', '=', queued.sessionId)
      .execute();
    await db.deleteFrom('conversations.code_sessions').where('id', '=', qaRun).execute();
    expect(agent.prompts[1]).toContain('reviewers left comments');
    expect(agent.prompts[1]).toContain('<comment author="raj" file="widget.ts" line="1">');
    expect(agent.prompts[1]).not.toContain('\nLGTM\n');
    // Pushed on top of the pull request's branch (not replacing it); no new pull request.
    const head = sh(bare, 'rev-parse', 'refs/heads/feature/PF-1-nova');
    expect(sh(bare, 'rev-parse', `${head}^`)).toBe(opened);
    expect(sh(bare, 'log', '-1', '--format=%s', head)).toBe('PF-1: fix the problems QA found');
    expect(sh(bare, 'show', `${head}:widget.ts`)).toBe('export const widget = () => 3;');
    expect(host.opened).toHaveLength(1);
    expect(host.replies[0]).toContain(head.slice(0, 7));
    expect(host.replies[0]).toContain('Checks passed (');
    expect(host.replies[0]).toContain('`widget` now returns 3');
    expect(host.replies[0]).toMatch(/_Nova \(AI employee\)_$/);

    // Its own reply is not a review comment; the comment made meanwhile is the next revision.
    const next = await check(900);
    expect(next).toMatchObject({ action: 'revise', comments: 1 });
    if (next.action !== 'revise') throw new Error('no revision');
    // Someone pushes to the branch while it works: their commit is never overwritten.
    agent.turn = (dir) => {
      const other = mkdtempSync(join(tmpdir(), 'aiw-wt-human-'));
      sh(tmpdir(), 'clone', '--quiet', '--branch', 'feature/PF-1-nova', bare, other);
      writeFileSync(join(other, 'notes.md'), 'by hand\n');
      sh(other, 'add', '.');
      sh(other, '-c', 'user.name=R', '-c', 'user.email=r@r', 'commit', '--quiet', '-m', 'by hand');
      sh(other, 'push', '--quiet', 'origin', 'feature/PF-1-nova');
      rmSync(other, { recursive: true, force: true });
      writeFileSync(join(dir, 'widget.ts'), 'export const snapshot = () => 3;\n');
      return { summary: '- Renamed it to `snapshot`', done: true, files: ['widget.ts'] };
    };
    const raced = await runTicketWork(deps(), { orgId: ctx.orgId, sessionId: next.sessionId });
    expect(raced.status).toBe('failed');
    expect(sh(bare, 'log', '-1', '--format=%s', 'refs/heads/feature/PF-1-nova')).toBe('by hand');
    expect(host.replies.at(-1)).toContain('someone pushed to the branch while I was working');

    // Merged while it works: nothing is pushed to the finished branch, and the PR is told.
    host.comments.push(comment('c4b', 'And add a docstring', at(950)));
    const late = await check(1100);
    expect(late).toMatchObject({ action: 'revise' });
    if (late.action !== 'revise') throw new Error('no revision');
    agent.turn = (dir) => {
      host.state = 'merged';
      writeFileSync(join(dir, 'widget.ts'), '/** The widget. */\nexport const widget = () => 3;\n');
      return { summary: '- Added a docstring', done: true, files: ['widget.ts'] };
    };
    const dropped = await runTicketWork(deps(), { orgId: ctx.orgId, sessionId: late.sessionId });
    expect(dropped).toMatchObject({ status: 'failed', prUrl: pr.url });
    expect(sh(bare, 'log', '-1', '--format=%s', 'refs/heads/feature/PF-1-nova')).toBe('by hand');
    expect(host.replies.at(-1)).toContain(
      "This pull request was merged while I was working on the review comments, so I didn't push anything.",
    );
    host.state = 'open';

    // A limit of revisions per pull request: then it says so once and stops.
    host.comments.push(comment('c5', 'One more thing: add a test', at(1200)));
    expect(await check(1500, { maxRevisions: 2 })).toEqual({
      action: 'none',
      why: 'revision limit',
    });
    expect(host.replies.at(-1)).toContain('@raj I have made 3 rounds of changes');
    expect(await check(1800, { maxRevisions: 2 })).toEqual({ action: 'none', why: 'nothing new' });

    // Merged: no longer watched.
    host.state = 'merged';
    expect(await check(2000)).toEqual({ action: 'closed', state: 'merged' });
    expect(await check(2100)).toEqual({ action: 'none', why: 'not open' });
  });

  it('builds on the open pull request when asked again, and follows up a merged one on a new branch', async () => {
    containers = new FakeContainers();
    agent = new FakeAgent();
    tracker = new FakeTracker();
    host = new FakeHost();
    host.nextPr = '60';
    const first = await queue('@Nova please do PF-1');
    expect(
      await runTicketWork(deps(), { orgId: ctx.orgId, sessionId: first.sessionId }),
    ).toMatchObject({
      status: 'done',
    });
    const opened = sh(bare, 'rev-parse', 'refs/heads/feature/PF-1-nova');
    const evidenceBefore = tracker.comments.length;

    // More detail in the conversation: a revision of that pull request, not the work again.
    const again = await queue('@Nova it should return 4, not 2', 'google_chat', false);
    const revision = await withTenant(db, ctx.orgId, (trx) =>
      trx
        .selectFrom('conversations.code_sessions as s')
        .innerJoin('conversations.pull_requests as p', 'p.id', 's.pull_request_id')
        .select(['p.number', 's.work_branch'])
        .where('s.id', '=', again.sessionId)
        .executeTakeFirstOrThrow(),
    );
    expect(revision).toEqual({ number: '60', work_branch: 'feature/PF-1-nova' });

    // Asked once more while that update runs: queued behind it, never refused.
    const setStatus = (id: string, status: 'queued' | 'running' | 'failed') =>
      withTenant(db, ctx.orgId, (trx) =>
        trx
          .updateTable('conversations.code_sessions')
          .set({ status, updated_at: new Date() })
          .where('id', '=', id)
          .execute(),
      );
    await setStatus(again.sessionId, 'running');
    const third = await queue('@Nova and make the badge a bit more left', 'google_chat', false);
    expect(third.afterCurrent).toBe(true);
    expect(await claimWorkSlot(deps(), { orgId: ctx.orgId, sessionId: third.sessionId })).toBe(
      'busy',
    );
    await setStatus(third.sessionId, 'failed');
    await setStatus(again.sessionId, 'queued');
    agent.turn = (dir) => {
      writeFileSync(join(dir, 'widget.ts'), 'export const widget = () => 4;\n');
      return { summary: '- `widget` returns 4 now', done: true, files: ['widget.ts'] };
    };
    const out = await runTicketWork(deps(), { orgId: ctx.orgId, sessionId: again.sessionId });
    expect(out).toMatchObject({
      status: 'done',
      prUrl: 'https://bitbucket.org/htds/web/pull-requests/60',
      notify: true,
    });
    expect(agent.prompts.at(-1)).toContain('Mia Wong asked you for more changes');
    expect(agent.prompts.at(-1)).toContain('build on it, never start over');
    // On top of the first change, on the same pull request; no new pull request.
    const head = sh(bare, 'rev-parse', 'refs/heads/feature/PF-1-nova');
    expect(sh(bare, 'rev-parse', `${head}^`)).toBe(opened);
    expect(sh(bare, 'log', '-1', '--format=%s', head)).toBe('PF-1: changes asked for by Mia Wong');
    expect(host.opened).toHaveLength(1);
    expect(host.replies.at(-1)).toContain(
      `Mia Wong asked me for more changes, so I pushed ${head.slice(0, 7)}`,
    );
    // No second "ready for review" comment on the ticket (at most the revision's evidence);
    // the conversation hears it's updated.
    expect(tracker.comments.length - evidenceBefore).toBeLessThanOrEqual(1);
    expect(
      tracker.comments
        .slice(evidenceBefore)
        .map((c) => text(c.body))
        .join(''),
    ).not.toContain('pull request');
    const update = await withTenant(db, ctx.orgId, (trx) =>
      trx
        .selectFrom('conversations.outbound_messages')
        .select(['kind', 'body'])
        .where('in_reply_to', '=', again.message.id)
        .executeTakeFirstOrThrow(),
    );
    expect(update.kind).toBe('update');
    expect(update.body).toContain('https://bitbucket.org/htds/web/pull-requests/60');
    expect(update.body).toContain('`widget` returns 4 now');

    // Merged: the next request is a follow-up on a branch of its own, and says so.
    await withTenant(db, ctx.orgId, (trx) =>
      trx
        .updateTable('conversations.pull_requests')
        .set({ state: 'merged' })
        .where('number', '=', '60')
        .execute(),
    );
    host.nextPr = '61';
    agent.turn = (dir) => {
      writeFileSync(join(dir, 'widget.ts'), '/** The widget. */\nexport const widget = () => 4;\n');
      return { summary: '- Documented `widget`', done: true, files: ['widget.ts'] };
    };
    const later = await queue('@Nova add a docstring to it too', 'google_chat', false);
    const follow = await runTicketWork(deps(), { orgId: ctx.orgId, sessionId: later.sessionId });
    expect(follow).toMatchObject({
      status: 'done',
      prUrl: 'https://bitbucket.org/htds/web/pull-requests/61',
    });
    expect(host.opened).toHaveLength(2);
    expect(host.opened[1]!.source).toBe('feature/PF-1-nova-2');
    expect(host.opened[1]!.description).toContain('Follow-up to #60, which was merged.');
    expect(agent.prompts.at(-1)).toContain('(#60) was already merged');

    // On the Tasks page: one ticket, in review on its newest pull request; the scorecard counts
    // the merged one with its change after opening.
    await withTenant(db, ctx.orgId, (trx) =>
      trx
        .updateTable('conversations.pull_requests')
        .set({ closed_at: new Date(Date.now() + 2 * 3_600_000) })
        .where('number', '=', '60')
        .execute(),
    );
    const { tasks, scorecard } = await withTenant(db, ctx.orgId, (trx) =>
      listTasks(trx, { days: 7, employeeId: nova.id }),
    );
    const task = tasks.find((t) => t.issue_key === 'PF-1')!;
    expect(task).toMatchObject({
      state: 'in_review',
      pull_requests: 2,
      pull_request: { number: '61', state: 'open', revisions: 0 },
    });
    expect(task.runs).toBeGreaterThanOrEqual(3);
    expect(scorecard.pull_requests.merged).toBeGreaterThanOrEqual(1);
    expect(scorecard.revisions_per_merged).toBeGreaterThan(0);
    expect(scorecard.median_hours_to_merge).not.toBeNull();
    expect(scorecard.runs.total).toBeGreaterThanOrEqual(3);
  });

  it('gives the coding agent its own Figma account, and leaves the design to it', async () => {
    containers = new FakeContainers();
    agent = new FakeAgent();
    tracker = new FakeTracker();
    host = new FakeHost();
    host.nextPr = '60';
    // Without Figma connected: no Figma tool, and told to ask when a design is needed.
    const before = await queue('@Nova please do PF-1');
    await runTicketWork(deps(), { orgId: ctx.orgId, sessionId: before.sessionId });
    expect(agent.setups[0]!.figma).toBeUndefined();
    expect(agent.prompts[0]).toContain('you have no Figma access');
    expect(agent.prompts[0]).toContain('the product manager will answer');

    // Nova's own Figma account.
    await withTenant(db, ctx.orgId, async (trx) => {
      const integration = await trx
        .insertInto('workforce.integrations')
        .values({
          org_id: ctx.orgId,
          kind: 'figma',
          base_url: 'https://www.figma.com',
          settings: '{}',
          created_by: admin.id,
          created_at: new Date(),
          updated_at: new Date(),
        })
        .returningAll()
        .executeTakeFirstOrThrow();
      const ref = await storeSecret(trx, secrets, ctx.orgId, 'tool:figma', 'figd_token_123');
      await trx
        .insertInto('workforce.employee_tools')
        .values({
          org_id: ctx.orgId,
          member_id: nova.id,
          integration_id: integration.id,
          kind: 'figma',
          account_id: 'u1',
          account_name: 'Nova Designs',
          account_email: null,
          credential_ref: ref,
          last_verified_at: new Date(),
          last_error: null,
          created_by: admin.id,
          created_at: new Date(),
          updated_at: new Date(),
        })
        .execute();
    });
    agent = new FakeAgent();
    const { sessionId } = await queue('@Nova please do PF-1 again');
    expect((await runTicketWork(deps(), { orgId: ctx.orgId, sessionId })).status).toBe('done');
    expect(agent.setups[0]!.figma).toEqual({ token: 'figd_token_123', account: 'Nova Designs' });
    expect(agent.prompts[0]).toContain('you can read Figma with the figma_get_design tool');
    expect(agent.prompts[0]).toContain('Decide yourself whether this work needs a design');
    // The token is for the Figma server only: never in what the agent is told.
    expect(agent.prompts[0]).not.toContain('figd_token_123');
  });

  it('posts dev evidence on the ticket: screenshots of the pages the change shows', async () => {
    const setStack = (stack: string | null) =>
      withTenant(db, ctx.orgId, (trx) =>
        trx
          .updateTable('workforce.repo_setups')
          .set({ stack_key: stack })
          .where('repo', '=', 'web')
          .execute(),
      );
    const evidence = { image: 'mcr.microsoft.com/playwright:v1.49.1-noble', playwright: '1.49.1' };
    await setStack('nextjs');
    // A test user to sign in as: its keys are for the browser alone.
    await withTenant(db, ctx.orgId, async (trx) => {
      const user = await storeSecret(trx, secrets, ctx.orgId, 'repo:env', 'qa@test.example');
      const pass = await storeSecret(trx, secrets, ctx.orgId, 'repo:env', 'qa-password-123');
      const app = await storeSecret(trx, secrets, ctx.orgId, 'repo:env', 'https://api.test');
      await trx
        .updateTable('workforce.repo_setups')
        .set({
          overrides: JSON.stringify({ previewLogin: '/login' }),
          secrets: JSON.stringify([
            { name: 'API_URL', kind: 'env', use: 'all', ref: app, updated_at: '' },
            { name: 'PREVIEW_USERNAME', kind: 'env', use: 'preview', ref: user, updated_at: '' },
            { name: 'PREVIEW_PASSWORD', kind: 'env', use: 'preview', ref: pass, updated_at: '' },
          ]),
        })
        .where('repo', '=', 'web')
        .execute();
    });
    try {
      containers = new FakeContainers();
      agent = new FakeAgent();
      agent.turn = (dir) => {
        writeFileSync(join(dir, 'widget.ts'), 'export const widget = () => 2;\n');
        return {
          summary: '- Added the snapshot widget',
          done: true,
          files: ['widget.ts'],
          // Only app paths are kept: never another site.
          pages: ['/dashboard?tab=snapshots', 'https://evil.test/x', '//evil.test', '/account'],
        };
      };
      tracker = new FakeTracker();
      host = new FakeHost();
      host.nextPr = '80';
      const { sessionId } = await queue('@Nova please do PF-1');
      // Nova's Drive allows files but the Workspace forbids sharing them.
      const kept: { run: string; files: string[] }[] = [];
      const drive = {
        save: async (_a: unknown, i: { run: string; files: { name: string }[] }) => {
          kept.push({ run: i.run, files: i.files.map((f) => f.name) });
          return {
            folderId: 'f',
            folderUrl: 'https://drive.google.com/drive/folders/f',
            shared: false,
            files: i.files.length,
          };
        },
      };
      const out = await runTicketWork(deps({ evidence, drive }), { orgId: ctx.orgId, sessionId });
      expect(out.status).toBe('done');
      expect(agent.prompts[0]).toContain('In pages, name up to 4 paths of the running app');
      // A copy of the pictures and the comment in Nova's Drive, linked above the signature.
      expect(kept).toEqual([
        {
          run: expect.stringMatching(/UTC screenshots$/) as unknown as string,
          files: ['PF-1-1-dashboard.png', 'PF-1-2-account.png', 'PF-1-dev-evidence.txt'],
        },
      ]);

      // The app: served with the project's dev script, no network; stopped afterwards.
      expect(containers.started).toHaveLength(1);
      expect(containers.started[0]).toMatchObject({ command: 'npm run dev', network: false });
      expect(containers.stopped).toBe(1);
      // The browser: Playwright's image, on the app's network only, with no keys.
      const browser = containers.runs.find((r) => r.command === 'node /aiw/shoot.mjs')!;
      expect(browser).toMatchObject({
        image: evidence.image,
        network: false,
        joinNetworkOf: 'app-1',
      });
      // The browser gets the test user only: never the project's keys.
      expect(browser.envFile).toBeDefined();
      expect(browser.env).toContain('AIW_PAGES=["/dashboard?tab=snapshots","/account"]');
      const lib = containers.runs.find((r) => r.command.includes('playwright-core@1.49.1'))!;
      expect(lib).toMatchObject({ image: evidence.image, network: true });

      // On the ticket: the pictures, shown inline under "dev evidence".
      expect(tracker.evidence).toHaveLength(1);
      const posted = tracker.evidence[0]!;
      expect(posted.key).toBe('PF-1');
      expect(posted.pictures).toEqual([
        { name: 'PF-1-1-dashboard.png', data: 'png of /dashboard?tab=snapshots' },
        { name: 'PF-1-2-account.png', data: 'png of /account' },
      ]);
      expect(posted.wiki).toMatch(/^h3\. dev evidence/);
      expect(posted.wiki).toContain(
        '*All evidence:* [Google Drive folder|https://drive.google.com/drive/folders/f] (only Nova can open it',
      );
      expect(
        (
          await withTenant(db, ctx.orgId, (trx) =>
            trx
              .selectFrom('conversations.code_sessions')
              .select('evidence_url')
              .where('id', '=', sessionId)
              .executeTakeFirstOrThrow(),
          )
        ).evidence_url,
      ).toBe('https://drive.google.com/drive/folders/f');
      expect(posted.wiki).toContain(
        '[pull request|https://bitbucket.org/htds/web/pull-requests/80]',
      );
      expect(posted.wiki).toContain(
        '*{{/dashboard?tab=snapshots}}*\n!PF-1-1-dashboard.png|width=900!',
      );
      expect(posted.wiki).toContain('I signed in as the test user first.');
      expect(posted.wiki).toContain('opened {{/login}} instead)');
      expect(browser.env).toContain('AIW_LOGIN_PATH=/login');
      expect(containers.envFiles.browser).toContain('PREVIEW_PASSWORD=qa-password-123');
      expect(containers.envFiles.browser).not.toContain('API_URL');
      expect(containers.envFiles['app-1']).toContain('API_URL=https://api.test');
      expect(containers.envFiles['app-1']).not.toContain('PREVIEW_');
      // The checks never get the test user either.
      for (const [command, env] of Object.entries(containers.envSeen)) {
        expect(`${command}: ${env}`).not.toContain('qa-password-123');
      }
      expect(text(tracker.comments.at(-1)!.body)).toContain(
        'Screenshots are in the dev evidence comment.',
      );

      // The app does not start: the ticket says so, and the work is still done.
      containers = new FakeContainers();
      containers.browser = 'no_server';
      tracker = new FakeTracker();
      host.nextPr = '81';
      const again = await queue('@Nova please do PF-1 once more');
      const second = await runTicketWork(deps({ evidence }), {
        orgId: ctx.orgId,
        sessionId: again.sessionId,
      });
      expect(second.status).toBe('done');
      expect(tracker.evidence[0]!.pictures).toEqual([]);
      expect(tracker.evidence[0]!.wiki).toContain(
        "I couldn't take screenshots with the change ([pull request|https://bitbucket.org/htds/web/pull-requests/81]",
      );
      expect(tracker.evidence[0]!.wiki).toContain('the app did not start with `npm run dev`');
      expect(containers.stopped).toBe(1);
      expect(text(tracker.comments.at(-1)!.body)).not.toContain('Screenshots are in');

      // No screen changed: nothing is served and nothing posted.
      containers = new FakeContainers();
      agent = new FakeAgent();
      tracker = new FakeTracker();
      host.nextPr = '82';
      const third = await queue('@Nova please do PF-1 one last time');
      await runTicketWork(deps({ evidence }), { orgId: ctx.orgId, sessionId: third.sessionId });
      expect(containers.started).toHaveLength(0);
      expect(tracker.evidence).toHaveLength(0);
    } finally {
      await setStack(null);
      await withTenant(db, ctx.orgId, (trx) =>
        trx
          .updateTable('workforce.repo_setups')
          .set({ overrides: '{}', secrets: '[]' })
          .where('repo', '=', 'web')
          .execute(),
      );
    }
  });

  it('refuses new work while Docker is down, and says so', async () => {
    const down = new FakeContainers();
    down.available = async () => null as unknown as string;
    const { message } = await withTenant(db, ctx.orgId, (trx) =>
      recordInbound(trx, {
        orgId: ctx.orgId,
        employeeId: nova.id,
        source: 'google_chat',
        externalId: `w-${run}-docker-down`,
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
    const r = await queueTicketWork(deps({ containers: down }), {
      orgId: ctx.orgId,
      employeeId: nova.id,
      messageId: message.id,
      issueKey: 'PF-3',
      request: 'do PF-3',
      repoHints: [],
    });
    expect(r).toEqual({
      reason:
        'the place where you run code (Docker on the worker machine) is not running; an admin needs to start it, then ask again',
    });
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

  it('works on one thing at a time: later work waits its turn, oldest first, and says what it is busy with', async () => {
    const status = (id: string) =>
      withTenant(db, ctx.orgId, (trx) =>
        trx
          .selectFrom('conversations.code_sessions')
          .select('status')
          .where('id', '=', id)
          .executeTakeFirstOrThrow(),
      ).then((r) => r.status);
    const end = (id: string) =>
      db
        .updateTable('conversations.code_sessions')
        .set({ status: 'done' })
        .where('id', '=', id)
        .execute();
    // Earlier tests' sessions are over.
    await db
      .updateTable('conversations.code_sessions')
      .set({ status: 'failed' })
      .where('employee_id', '=', nova.id)
      .where('status', 'in', ['queued', 'running', 'waiting'])
      .execute();

    const a = await queue('@Nova please fix PF-1');
    expect(a.behind).toBeUndefined();
    const b = await queue('@Nova please fix PF-2', 'google_chat', true, 'PF-2');
    const c = await queue('@Nova please fix PF-3', 'google_chat', true, 'PF-3');
    // Busy: queued, and the reply names what it is working on.
    expect(b.behind).toBe('PF-1');
    expect(c.behind).toBe('PF-1');
    const claim = (sessionId: string) => claimWorkSlot(deps(), { orgId: ctx.orgId, sessionId });
    // The newest asks first: not its turn yet.
    expect(await claim(c.sessionId)).toBe('busy');
    expect(await claim(a.sessionId)).toBe('claimed');
    expect(await status(a.sessionId)).toBe('running');
    expect(await claim(b.sessionId)).toBe('busy');
    expect(await status(b.sessionId)).toBe('queued');
    // A session already claimed is simply run.
    expect(await claim(a.sessionId)).toBe('go');
    await end(a.sessionId);
    expect(await claim(c.sessionId)).toBe('busy');
    expect(await claim(b.sessionId)).toBe('claimed');
    await end(b.sessionId);
    expect(await claim(c.sessionId)).toBe('claimed');
    await end(c.sessionId);
  });

  it('does a ticket once when it is asked for twice before the work starts', async () => {
    await db
      .updateTable('conversations.code_sessions')
      .set({ status: 'failed' })
      .where('employee_id', '=', nova.id)
      .where('status', 'in', ['queued', 'running', 'waiting'])
      .execute();
    const request = (id: string) =>
      withTenant(db, ctx.orgId, (trx) =>
        trx
          .selectFrom('conversations.code_sessions')
          .select('request')
          .where('id', '=', id)
          .executeTakeFirstOrThrow(),
      ).then((r) => r.request ?? '');
    const sessions = () =>
      withTenant(db, ctx.orgId, (trx) =>
        trx
          .selectFrom('conversations.code_sessions')
          .select('id')
          .where('employee_id', '=', nova.id)
          .where('issue_key', '=', 'PF-1')
          .where('status', '=', 'queued')
          .execute(),
      );

    const first = await queue('@Nova please do PF-1');
    expect(first.joined).toBe(false);
    // From a second place (an email, a ticket comment) before it started: the same work.
    const second = await queue('@Nova PF-1 needs a dark mode too', 'google_chat', false);
    expect(second.joined).toBe(true);
    expect(second.sessionId).toBe(first.sessionId);
    expect(await request(first.sessionId)).toContain('PF-1 needs a dark mode too');
    // The very same ask again adds nothing.
    await queue('@Nova PF-1 needs a dark mode too', 'google_chat', false);
    const asked = await request(first.sessionId);
    expect(asked.split('PF-1 needs a dark mode too')).toHaveLength(2);
    expect(await sessions()).toHaveLength(1);

    // Once it is running, a new ask waits its turn as work of its own…
    await db
      .updateTable('conversations.code_sessions')
      .set({ status: 'running', updated_at: new Date() })
      .where('id', '=', first.sessionId)
      .execute();
    const later = await queue('@Nova and the badge on PF-1 too', 'google_chat', false);
    expect(later.joined).toBe(false);
    expect(later.sessionId).not.toBe(first.sessionId);
    expect(later.behind).toBe('PF-1');
    await db
      .updateTable('conversations.code_sessions')
      .set({ status: 'failed' })
      .where('id', 'in', [first.sessionId, later.sessionId])
      .execute();
  });

  it('builds on the pull request the ticket got while it waited, instead of starting over', async () => {
    containers = new FakeContainers();
    agent = new FakeAgent();
    tracker = new FakeTracker();
    host = new FakeHost();
    host.nextPr = '88';
    await db
      .updateTable('conversations.code_sessions')
      .set({ status: 'failed' })
      .where('employee_id', '=', nova.id)
      .where('status', 'in', ['queued', 'running', 'waiting'])
      .execute();
    const first = await queue('@Nova please do PF-1');
    await db
      .updateTable('conversations.code_sessions')
      .set({ status: 'running', updated_at: new Date() })
      .where('id', '=', first.sessionId)
      .execute();
    // Asked again while the first run works, before its pull request exists.
    const again = await queue('@Nova also make PF-1 return 4', 'google_chat', false);
    expect(again.sessionId).not.toBe(first.sessionId);
    await db
      .updateTable('conversations.code_sessions')
      .set({ status: 'queued' })
      .where('id', '=', first.sessionId)
      .execute();
    expect(
      await runTicketWork(deps(), { orgId: ctx.orgId, sessionId: first.sessionId }),
    ).toMatchObject({ status: 'done' });
    const opened = sh(bare, 'rev-parse', 'refs/heads/feature/PF-1-nova');
    expect(host.opened).toHaveLength(1);

    // Its turn: the pull request is open now, so it updates it on the same branch.
    agent.turn = (dir) => {
      writeFileSync(join(dir, 'widget.ts'), 'export const widget = () => 4;\n');
      return { summary: '- `widget` returns 4 now', done: true, files: ['widget.ts'] };
    };
    const out = await runTicketWork(deps(), { orgId: ctx.orgId, sessionId: again.sessionId });
    expect(out).toMatchObject({
      status: 'done',
      prUrl: 'https://bitbucket.org/htds/web/pull-requests/88',
    });
    expect(agent.prompts.at(-1)).toContain('build on it, never start over');
    const head = sh(bare, 'rev-parse', 'refs/heads/feature/PF-1-nova');
    expect(sh(bare, 'rev-parse', `${head}^`)).toBe(opened);
    expect(host.opened).toHaveLength(1);
  });

  it('takes no new ticket past its open ticket limit, but keeps working on the ones it has', async () => {
    await db
      .updateTable('workforce.ai_profiles')
      .set({ max_open_tasks: 1 })
      .where('member_id', '=', nova.id)
      .execute();
    try {
      const { sessionId } = await queue('@Nova please fix PF-1');
      const ask = async (issueKey: string) => {
        const { message } = await withTenant(db, ctx.orgId, (trx) =>
          recordInbound(trx, {
            orgId: ctx.orgId,
            employeeId: nova.id,
            source: 'google_chat',
            externalId: `w-${run}-open-${++n}`,
            threadKey: null,
            spaceName: 'spaces/eng',
            spaceType: 'space',
            senderEmail: `mia@${domain}`,
            senderName: 'Mia Wong',
            subject: null,
            body: `please fix ${issueKey}`,
            mentions: [],
            to: [],
            cc: [],
            sentAt: new Date(),
          }),
        );
        return queueTicketWork(deps(), {
          orgId: ctx.orgId,
          employeeId: nova.id,
          messageId: message.id,
          issueKey,
          request: `please fix ${issueKey}`,
          repoHints: [],
        });
      };
      expect(await ask('PF-3')).toEqual({
        reason:
          'you already have 1 ticket in progress (your limit is 1); ask them to send this again once one of those is merged or closed',
      });
      // More work on the ticket it already has is not a new ticket.
      expect(await ask('PF-1')).toHaveProperty('sessionId');
      await db
        .updateTable('conversations.code_sessions')
        .set({ status: 'failed' })
        .where('employee_id', '=', nova.id)
        .where('status', 'in', ['queued', 'running', 'waiting'])
        .execute();
      expect(sessionId).toBeTruthy();
    } finally {
      await db
        .updateTable('workforce.ai_profiles')
        .set({ max_open_tasks: 6 })
        .where('member_id', '=', nova.id)
        .execute();
    }
  });
});
