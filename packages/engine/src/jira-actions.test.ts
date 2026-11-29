import { Writable } from 'node:stream';
import { createDb, createMigrator, withTenant, type Member } from '@aiw/db';
import { createLogger } from '@aiw/logger';
import type { ActorContext } from '@aiw/platform';
import { addPerson, hireEmployee, registerOrganization } from '@aiw/workforce';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { AdfNode, JiraIssue, JiraTransition, JiraUser, JiraWriter } from './jira';
import { runJiraActions, type JiraActionDeps } from './jira-actions';
import type { StructuredLlm, StructuredRequest } from './llm';
import { recordInbound, type InboundInput } from './messages';

const url = process.env.TEST_DATABASE_URL;
const silent = createLogger({
  service: 'test',
  destination: new Writable({ write: (_c, _e, cb) => cb() }),
});

class FakeLlm implements StructuredLlm {
  readonly model = 'fake';
  requests: StructuredRequest[] = [];
  next: unknown[] = [];
  async generate(request: StructuredRequest) {
    this.requests.push(request);
    return {
      text: JSON.stringify(this.next.shift()),
      model: 'fake',
      inputTokens: 1,
      outputTokens: 1,
      latencyMs: 1,
    };
  }
}

class FakeWriter implements JiraWriter {
  calls: { op: string; key: string; arg?: unknown }[] = [];
  users = new Map<string, JiraUser>();
  allows = (key: string) => key.startsWith('PF-');
  async myself() {
    return { accountId: 'acc-nova', displayName: 'Tushar', email: null };
  }
  async findUser(email: string) {
    return this.users.get(email) ?? null;
  }
  async transitions(): Promise<JiraTransition[]> {
    return [
      { id: '21', name: 'Start progress', to: 'In Progress' },
      { id: '31', name: 'Done', to: 'Done' },
    ];
  }
  async transition(key: string, id: string) {
    this.calls.push({ op: 'transition', key, arg: id });
  }
  async comment(key: string, body: AdfNode) {
    this.calls.push({ op: 'comment', key, arg: body });
    return { id: 'c1' };
  }
  async assign(key: string, accountId: string) {
    this.calls.push({ op: 'assign', key, arg: accountId });
  }
}

const issue = (key: string): JiraIssue => ({
  key,
  url: `https://x.atlassian.net/browse/${key}`,
  type: 'Story',
  summary: 'Snapshot widget',
  status: 'To Do',
  statusCategory: 'To Do',
  assignee: 'Chirag Dubey',
  reporter: 'Raj Kumar',
  assigneeAccount: { accountId: 'acc-chirag', displayName: 'Chirag Dubey' },
  reporterAccount: { accountId: 'acc-raj', displayName: 'Raj Kumar' },
  commenters: [],
  priority: null,
  created: null,
  updated: null,
  due: null,
  labels: [],
  parent: null,
  sprint: null,
  description: 'Build it',
  comments: [],
});

const step = (over: Record<string, unknown>) => ({
  kind: 'comment',
  key: 'PF-1',
  comment: '',
  mention: [],
  to_status: '',
  ...over,
});

describe.skipIf(!url)('jira actions', () => {
  const db = createDb({ connectionString: url ?? 'postgres://unused', logger: silent });
  const run = Date.now().toString(36);
  const domain = `jira-${run}.test`;
  const llm = new FakeLlm();
  let writer: FakeWriter;
  let admin: Member;
  let nova: Member;
  let grace: Member;
  let mia: Member;
  let ctx: ActorContext;
  let n = 0;
  const inOrg = <T>(fn: Parameters<typeof withTenant<T>>[2]) => withTenant(db, ctx.orgId, fn);
  const deps = (over: Partial<JiraActionDeps> = {}): JiraActionDeps => ({
    db,
    llm,
    writer,
    logger: silent,
    perHour: 20,
    ...over,
  });

  async function ask(body: string, over: Partial<InboundInput> = {}) {
    const { message } = await inOrg((trx) =>
      recordInbound(trx, {
        orgId: ctx.orgId,
        employeeId: nova.id,
        source: 'google_chat',
        externalId: `j-${run}-${++n}`,
        threadKey: null,
        spaceName: 'spaces/pf',
        spaceType: 'space',
        senderEmail: mia.email,
        senderName: 'Mia Wong',
        subject: null,
        body,
        mentions: [],
        to: [],
        cc: [],
        sentAt: new Date(),
        ...over,
      }),
    );
    return message;
  }
  const request = (message: Awaited<ReturnType<typeof ask>>) => ({
    orgId: ctx.orgId,
    employee: { id: nova.id, name: 'Nova' },
    message,
    thread: [],
    issues: [issue('PF-1')],
    channel: 'chat' as const,
  });

  beforeAll(async () => {
    const up = await createMigrator(db as never).migrateToLatest();
    if (up.error) throw up.error;
    const reg = await registerOrganization(db, {
      subject: `test:jira-${run}`,
      email: `owner@${domain}`,
      displayName: 'Owner',
      orgName: 'Jira Co',
      domain,
      requestId: 'req-setup',
    });
    admin = reg.member;
    ctx = { orgId: reg.organization.id, actorMemberId: admin.id, requestId: 'req-test' };
    const person = (name: string, title: string, managerId: string | null) =>
      inOrg((trx) =>
        addPerson(trx, ctx, admin, {
          displayName: name,
          email: `${name.split(' ')[0]!.toLowerCase()}@${domain}`,
          title,
          role: 'member',
          orgUnitId: null,
          managerId,
        }),
      );
    grace = await person('Grace Hopper', 'Engineering Manager', null);
    mia = await person('Mia Wong', 'Product Manager', grace.id);
    nova = await inOrg((trx) =>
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

  it('takes a ticket: assigns it, moves it, then comments with @mentions, once', async () => {
    writer = new FakeWriter();
    writer.users.set(grace.email!, {
      accountId: 'acc-grace',
      displayName: 'Grace Hopper',
      email: null,
    });
    const message = await ask('@Nova can you pick up PF-1?');
    llm.next.push({
      act: true,
      confidence: 0.9,
      reason: 'Asked to pick it up',
      actions: [
        step({ comment: 'Started on this.', mention: ['Chirag Dubey', 'Grace Hopper'] }),
        step({ kind: 'transition', to_status: 'In Progress' }),
        step({ kind: 'assign_to_me' }),
      ],
    });
    const r = await runJiraActions(deps(), request(message));
    expect(writer.calls.map((c) => c.op)).toEqual(['assign', 'transition', 'comment']);
    expect(writer.calls[0]!.arg).toBe('acc-nova');
    expect(writer.calls[1]!.arg).toBe('21');
    const doc = writer.calls[2]!.arg as AdfNode;
    const first = doc.content![0]!.content!;
    expect(first.filter((c) => c.type === 'mention').map((c) => c.attrs!.id)).toEqual([
      'acc-chirag',
      'acc-grace',
    ]);
    expect(first.at(-1)).toEqual({ type: 'text', text: 'Started on this.' });
    expect(JSON.stringify(doc.content!.at(-1))).toContain(
      'Nova (AI employee), asked by Mia Wong in Google Chat',
    );
    expect(r.outcomes.map((o) => o.status)).toEqual(['done', 'done', 'done']);
    expect(r.notes[0]).toContain(
      'Jira changes you made just now: assigned PF-1 to yourself; moved PF-1 to In Progress; commented on PF-1, mentioning Chirag Dubey, Grace Hopper.',
    );
    // The planner saw who can be mentioned and why.
    const prompt = llm.requests.at(-1)!.input;
    expect(prompt).toContain('- Grace Hopper (manager of Mia Wong)');
    expect(prompt).toContain('- Mia Wong (asked for this, Product Manager)');
    expect(prompt).toContain('Statuses it can move to: In Progress, Done');

    const audit = await inOrg((trx) =>
      trx
        .selectFrom('platform.audit_logs')
        .select('action')
        .where('actor_member_id', '=', nova.id)
        .execute(),
    );
    expect(audit.map((a) => a.action).sort()).toEqual([
      'jira.assigned',
      'jira.commented',
      'jira.moved',
    ]);

    // Again for the same message (a retry): nothing planned or changed twice.
    const before = llm.requests.length;
    const again = await runJiraActions(deps(), request(message));
    expect(llm.requests.length).toBe(before);
    expect(writer.calls).toHaveLength(3);
    expect(again.outcomes.map((o) => o.status)).toEqual(['done', 'done', 'done']);
  });

  it('always mentions someone, and skips moves the workflow does not allow', async () => {
    writer = new FakeWriter();
    const message = await ask('@Nova note on PF-1 that the API is ready, and close it');
    llm.next.push({
      act: true,
      confidence: 0.85,
      reason: 'Asked to comment',
      actions: [
        step({ comment: 'The API is ready.' }),
        step({ kind: 'transition', to_status: 'Closed' }),
      ],
    });
    const r = await runJiraActions(deps(), request(message));
    expect(writer.calls.map((c) => c.op)).toEqual(['comment']);
    const mention = (writer.calls[0]!.arg as AdfNode).content![0]!.content![0]!;
    expect(mention).toMatchObject({ type: 'mention', attrs: { id: 'acc-chirag' } });
    expect(r.notes.join(' ')).toContain(
      'Jira changes not made: move PF-1 to Closed (its workflow has no such step from To Do)',
    );
  });

  it('mentions the assignee when the people chosen have no Jira account', async () => {
    writer = new FakeWriter();
    llm.next.push({
      act: true,
      confidence: 0.9,
      reason: 'Comment',
      actions: [step({ comment: 'Ready for QA.', mention: ['Grace Hopper'] })],
    });
    const r = await runJiraActions(deps(), request(await ask('@Nova tell Grace on PF-1')));
    const mention = (writer.calls[0]!.arg as AdfNode).content![0]!.content![0]!;
    expect(mention).toMatchObject({ type: 'mention', attrs: { id: 'acc-chirag' } });
    expect(r.outcomes[0]!.status).toBe('done');
  });

  it('asks instead of acting when unsure, and changes nothing for test messages', async () => {
    writer = new FakeWriter();
    llm.next.push({
      act: true,
      confidence: 0.4,
      reason: 'Not clear which change',
      actions: [step({ comment: 'x' })],
    });
    const unsure = await runJiraActions(deps(), request(await ask('@Nova PF-1?')));
    expect(unsure.notes[0]).toMatch(/not sure .* Ask one short question/);

    llm.next.push({
      act: true,
      confidence: 0.9,
      reason: 'ok',
      actions: [step({ kind: 'transition', to_status: 'In Progress' })],
    });
    const test = await runJiraActions(
      deps(),
      request(await ask('start PF-1', { source: 'simulated' })),
    );
    expect(writer.calls).toEqual([]);
    expect(test.notes[0]).toContain(
      'This is only a test message, so nothing was changed in Jira. For a real message you would have: moved PF-1 to In Progress.',
    );
  });

  it('refuses outsiders and stops at the hourly limit', async () => {
    writer = new FakeWriter();
    const outsider = await ask('@Nova close PF-1', { senderEmail: 'x@else.test', senderName: 'X' });
    const r = await runJiraActions(deps(), request(outsider));
    expect(r.notes[0]).toContain('only people in the organization');

    const limited = await runJiraActions(
      deps({ perHour: 3 }),
      request(await ask('@Nova comment on PF-1')),
    );
    expect(limited.notes[0]).toContain('limit of 3 Jira changes an hour');
    expect(writer.calls).toEqual([]);
  });
});
