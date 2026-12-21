import { randomBytes } from 'node:crypto';
import { Writable } from 'node:stream';
import { createDb, createMigrator, withTenant, type Member } from '@aiw/db';
import { createLogger } from '@aiw/logger';
import { SecretBox, storeSecret, type ActorContext } from '@aiw/platform';
import { addPerson, hireEmployee, registerOrganization } from '@aiw/workforce';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { recordInbound } from '../messages';
import { CodeAgentError, type CodeAgent, type CodeQuestion } from './agent';
import { answerCodeQuestion, chooseRepo, cloneUrls, type CodeDeps } from './questions';
import type { CheckoutRequest, Sandbox } from './sandbox';

const url = process.env.TEST_DATABASE_URL;
const silent = createLogger({
  service: 'test',
  destination: new Writable({ write: (_c, _e, cb) => cb() }),
});

describe('choosing the repository and clone addresses', () => {
  it('takes a named repository, else the only one, else asks', () => {
    expect(chooseRepo({ repos: ['web', 'api'] }, ['acme/api'], 'where is x?')).toEqual({
      repo: 'api',
    });
    expect(chooseRepo({ repos: ['web', 'api'] }, [], 'in the web repo, where is x?')).toEqual({
      repo: 'web',
    });
    expect(chooseRepo({ repos: ['web'] }, [], 'where is x?')).toEqual({ repo: 'web' });
    // Another repository by name: never answered from its own.
    expect(chooseRepo({ repos: ['web'] }, ['shop_backend'], 'what does /health return?')).toEqual({
      ask: expect.stringContaining('shop_backend, which is not one of your repositories (web)'),
    });
    expect(chooseRepo({ repos: ['web', 'api'] }, [], 'where is x?')).toEqual({
      ask: 'Ask which repository they mean: web, api.',
    });
    // "web" inside another word does not count.
    expect(chooseRepo({ repos: ['web', 'api'] }, [], 'the webview form?')).toMatchObject({
      ask: expect.any(String),
    });
  });

  it('puts the token only in the clone address', () => {
    const u = cloneUrls(
      {
        toolId: 't',
        host: 'bitbucket',
        owner: 'htds',
        repos: [],
        branch: null,
        token: 'ATATT/x+y',
        email: null,
        branches: {},
      },
      'web',
    );
    expect(u.cloneUrl).toBe(
      'https://x-bitbucket-api-token-auth:ATATT%2Fx%2By@bitbucket.org/htds/web.git',
    );
    expect(u.publicUrl).toBe('https://bitbucket.org/htds/web.git');
    expect(u.secrets).toEqual(['ATATT/x+y', 'ATATT%2Fx%2By']);
  });
});

class FakeSandbox implements Sandbox {
  requests: CheckoutRequest[] = [];
  cleaned = 0;
  async checkout(request: CheckoutRequest) {
    this.requests.push(request);
    return {
      dir: '/tmp/fake/repo',
      home: '/tmp/fake/home',
      commit: 'abc123',
      branch: request.branches?.[0] ?? null,
      cleanup: async () => {
        this.cleaned++;
      },
    };
  }
}

class FakeAgent implements CodeAgent {
  readonly name = 'fake';
  asked: CodeQuestion[] = [];
  fail: CodeAgentError | null = null;
  async ask(q: CodeQuestion) {
    this.asked.push(q);
    if (this.fail) throw this.fail;
    return {
      answer: 'Deletion is blocked when the user has an open loan, in canDelete.',
      files: [{ path: 'src/delete-account.ts', why: 'the check' }],
      confident: true,
      model: 'fake-codex',
      usage: { input: 1200, output: 80 },
    };
  }
}

describe.skipIf(!url)('code questions', () => {
  const db = createDb({ connectionString: url ?? 'postgres://unused', logger: silent });
  const run = Date.now().toString(36);
  const domain = `code-${run}.test`;
  const secrets = new SecretBox(randomBytes(32).toString('base64'));
  const sandbox = new FakeSandbox();
  const agent = new FakeAgent();
  let admin: Member;
  let nova: Member;
  let ctx: ActorContext;
  let n = 0;
  const deps = (over: Partial<CodeDeps> = {}): CodeDeps => ({
    db,
    secrets,
    sandbox,
    agent,
    logger: silent,
    perDay: 10,
    timeoutMs: 60_000,
    ...over,
  });

  async function message(body: string) {
    const { message } = await withTenant(db, ctx.orgId, (trx) =>
      recordInbound(trx, {
        orgId: ctx.orgId,
        employeeId: nova.id,
        source: 'simulated',
        externalId: `c-${run}-${++n}`,
        threadKey: null,
        spaceName: 'spaces/eng',
        spaceType: 'space',
        senderEmail: `mia@${domain}`,
        senderName: 'Mia',
        subject: null,
        body,
        mentions: [],
        to: [],
        cc: [],
        sentAt: new Date(),
      }),
    );
    return message;
  }
  const ask = async (body: string, over: Partial<CodeDeps> = {}) =>
    answerCodeQuestion(deps(over), {
      orgId: ctx.orgId,
      employee: { id: nova.id, name: 'Nova' },
      message: await message(body),
      question: body,
      repoHints: [],
      context: 'Mia: we are on PF-7643',
    });

  beforeAll(async () => {
    const up = await createMigrator(db as never).migrateToLatest();
    if (up.error) throw up.error;
    const reg = await registerOrganization(db, {
      subject: `test:code-${run}`,
      email: `owner@${domain}`,
      displayName: 'Owner',
      orgName: 'Code Co',
      domain,
      requestId: 'req-setup',
    });
    admin = reg.member;
    ctx = { orgId: reg.organization.id, actorMemberId: admin.id, requestId: 'req-test' };
    await withTenant(db, ctx.orgId, (trx) =>
      addPerson(trx, ctx, admin, {
        displayName: 'Mia',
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
  });
  afterAll(() => db.destroy());

  it('says so when no code host account is connected', async () => {
    const r = await ask('where is the delete-account check?');
    expect(r.evidence).toBeNull();
    expect(r.notes[0]).toMatch(/no code host account is connected/);
    expect(agent.asked).toEqual([]);
  });

  it('answers from a checkout of the allowed repository, once, and records it', async () => {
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
      const ref = await storeSecret(trx, secrets, ctx.orgId, 'tool:git_host', 'bb-token');
      await trx
        .insertInto('workforce.employee_tools')
        .values({
          org_id: ctx.orgId,
          member_id: nova.id,
          integration_id: integration.id,
          kind: 'git_host',
          account_id: 'acc',
          account_name: 'Nova',
          account_email: null,
          credential_ref: ref,
          last_verified_at: new Date(),
          last_error: null,
          created_by: admin.id,
          created_at: new Date(),
          updated_at: new Date(),
        })
        .execute();
      await trx
        .insertInto('workforce.employee_repos')
        .values({ org_id: ctx.orgId, member_id: nova.id, repo: 'web' })
        .execute();
    });
    const msg = await message('where is the delete-account check?');
    const input = {
      orgId: ctx.orgId,
      employee: { id: nova.id, name: 'Nova' },
      message: msg,
      question: msg.body,
      repoHints: [],
      ticketKeys: ['PF-7643'],
      context: 'Mia: we are on PF-7643',
    };
    const r = await answerCodeQuestion(deps(), input);
    expect(r.notes).toEqual([]);
    expect(r.evidence).toMatchObject({
      source: 'code',
      kind: 'web (branch feature/PF-7643)',
      label: 'web: src/delete-account.ts',
    });
    expect(r.evidence!.content).toContain('src/delete-account.ts: the check');
    // The ticket's branches first, then the organization's default branch.
    expect(sandbox.requests.at(-1)!.branches).toEqual([
      'feature/PF-7643',
      'PF-7643',
      'bugfix/PF-7643',
      'stage',
    ]);
    expect(sandbox.requests.at(-1)).toMatchObject({
      publicUrl: 'https://bitbucket.org/htds/web.git',
      secrets: ['bb-token', 'bb-token'],
    });
    expect(sandbox.requests.at(-1)!.cloneUrl).toContain('bb-token@bitbucket.org/htds/web.git');
    expect(agent.asked.at(-1)).toMatchObject({
      workdir: '/tmp/fake/repo',
      repo: 'htds/web (branch feature/PF-7643)',
      context: 'Mia: we are on PF-7643',
    });
    expect(sandbox.cleaned).toBe(1);

    // Work on the ticket has its own branch (its pull request's): that is read first.
    const later = await message('is the badge on the left now?');
    await withTenant(db, ctx.orgId, (trx) =>
      trx
        .insertInto('conversations.code_sessions')
        .values({
          org_id: ctx.orgId,
          employee_id: nova.id,
          message_id: later.id,
          kind: 'change',
          host: 'bitbucket',
          repo: 'web',
          agent: 'fake',
          status: 'done',
          issue_key: 'PF-7643',
          work_branch: 'feature/PF-7643-nova-2',
          request: 'do PF-7643',
          created_at: new Date(),
          updated_at: new Date(),
        })
        .execute(),
    );
    await answerCodeQuestion(deps(), { ...input, message: later, question: later.body });
    expect(sandbox.requests.at(-1)!.branches!.slice(0, 2)).toEqual([
      'feature/PF-7643-nova-2',
      'feature/PF-7643',
    ]);

    const session = await withTenant(db, ctx.orgId, (trx) =>
      trx
        .selectFrom('conversations.code_sessions')
        .selectAll()
        .where('message_id', '=', msg.id)
        .executeTakeFirstOrThrow(),
    );
    expect(session).toMatchObject({
      status: 'done',
      repo: 'web',
      host: 'bitbucket',
      commit_sha: 'abc123',
      agent: 'fake',
      model: 'fake-codex',
      input_tokens: 1200,
      confident: true,
    });
    const audit = await withTenant(db, ctx.orgId, (trx) =>
      trx
        .selectFrom('platform.audit_logs')
        .select('action')
        .where('actor_member_id', '=', nova.id)
        .execute(),
    );
    expect(audit.map((a) => a.action)).toContain('code.asked');

    // The same message again (a retry): the answer is reused, the agent not asked again.
    const asked = agent.asked.length;
    const again = await answerCodeQuestion(deps(), input);
    expect(again.evidence?.content).toBe(r.evidence!.content);
    expect(agent.asked).toHaveLength(asked);
  });

  it('records a failed or slow session, says so, and still cleans up', async () => {
    agent.fail = new CodeAgentError('timeout', 'slow');
    const cleaned = sandbox.cleaned;
    const r = await ask('how does pagination work?');
    expect(r.evidence).toBeNull();
    expect(r.notes[0]).toMatch(/took too long/);
    expect(sandbox.cleaned).toBe(cleaned + 1);
    agent.fail = null;
  });

  it('stops at the daily limit', async () => {
    const r = await ask('what does the api do?', { perDay: 1 });
    expect(r.evidence).toBeNull();
    expect(r.notes[0]).toMatch(/limit of 1 code questions a day/);
  });
});
