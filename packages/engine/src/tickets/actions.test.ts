import { Writable } from 'node:stream';
import { createDb, createMigrator, withTenant, type Member } from '@aiw/db';
import { createLogger } from '@aiw/logger';
import type { ActorContext } from '@aiw/platform';
import { addPerson, hireEmployee, registerOrganization } from '@aiw/workforce';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { StructuredLlm, StructuredRequest } from '../llm';
import { recordInbound, type InboundInput } from '../messages';
import { runTicketActions, type TicketActionDeps } from './actions';
import type {
  RichText,
  Ticket,
  TicketPerson,
  TicketTransition,
  TicketUser,
  TicketWriter,
} from './types';

/** The people a comment mentions, in order. */
const mentionsIn = (body: RichText) =>
  body.paragraphs[0]!.filter((i): i is { mention: TicketPerson } => 'mention' in i).map(
    (i) => i.mention.id,
  );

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

class FakeWriter implements TicketWriter {
  readonly provider = 'jira';
  readonly name = 'Jira';
  readonly site = 'x.atlassian.net';
  calls: { op: string; key: string; arg?: unknown }[] = [];
  users = new Map<string, TicketUser>();
  allows = (key: string) => key.startsWith('PF-');
  keysIn = () => [];
  getTicket = async () => null;
  search = async () => [];
  recentlyUpdated = async () => [];
  listComments = async () => [];
  async me() {
    return { id: 'acc-nova', name: 'Tushar', email: null };
  }
  async findUser(email: string) {
    return this.users.get(email) ?? null;
  }
  async transitions(): Promise<TicketTransition[]> {
    return [
      { id: '21', name: 'Start progress', to: 'In Progress' },
      { id: '31', name: 'Done', to: 'Done' },
    ];
  }
  async transition(key: string, id: string) {
    this.calls.push({ op: 'transition', key, arg: id });
  }
  async comment(key: string, body: RichText) {
    this.calls.push({ op: 'comment', key, arg: body });
    return { id: 'c1' };
  }
  async assign(key: string, personId: string) {
    this.calls.push({ op: 'assign', key, arg: personId });
  }
}

const issue = (key: string): Ticket => ({
  key,
  url: `https://x.atlassian.net/browse/${key}`,
  type: 'Story',
  summary: 'Snapshot widget',
  status: 'To Do',
  statusCategory: 'To Do',
  assignee: { id: 'acc-chirag', name: 'Chirag Dubey' },
  reporter: { id: 'acc-raj', name: 'Raj Kumar' },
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
  const deps = (over: Partial<TicketActionDeps> = {}): TicketActionDeps => ({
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
    tickets: [issue('PF-1')],
    via: 'Google Chat',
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
      id: 'acc-grace',
      name: 'Grace Hopper',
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
    const r = await runTicketActions(deps(), request(message));
    expect(writer.calls.map((c) => c.op)).toEqual(['assign', 'transition', 'comment']);
    expect(writer.calls[0]!.arg).toBe('acc-nova');
    expect(writer.calls[1]!.arg).toBe('21');
    const doc = writer.calls[2]!.arg as RichText;
    expect(mentionsIn(doc)).toEqual(['acc-chirag', 'acc-grace']);
    expect(doc.paragraphs[0]!.at(-1)).toEqual({ text: 'Started on this.' });
    expect(doc.footer).toContain('Nova (AI employee), asked by Mia Wong in Google Chat');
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
      'ticket.assigned',
      'ticket.commented',
      'ticket.moved',
    ]);

    // Again for the same message (a retry): nothing planned or changed twice.
    const before = llm.requests.length;
    const again = await runTicketActions(deps(), request(message));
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
    const r = await runTicketActions(deps(), request(message));
    expect(writer.calls.map((c) => c.op)).toEqual(['comment']);
    expect(mentionsIn(writer.calls[0]!.arg as RichText)).toEqual(['acc-chirag', 'acc-raj']);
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
    const r = await runTicketActions(deps(), request(await ask('@Nova tell Grace on PF-1')));
    expect(mentionsIn(writer.calls[0]!.arg as RichText)).toEqual(['acc-chirag', 'acc-raj']);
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
    const unsure = await runTicketActions(deps(), request(await ask('@Nova PF-1?')));
    expect(unsure.notes[0]).toMatch(/not sure .* Ask one short question/);

    llm.next.push({
      act: true,
      confidence: 0.9,
      reason: 'ok',
      actions: [step({ kind: 'transition', to_status: 'In Progress' })],
    });
    const test = await runTicketActions(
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
    const r = await runTicketActions(deps(), request(outsider));
    expect(r.notes[0]).toContain('only people in the organization');

    const limited = await runTicketActions(
      deps({ perHour: 3 }),
      request(await ask('@Nova comment on PF-1')),
    );
    expect(limited.notes[0]).toContain('limit of 3 ticket changes an hour');
    expect(writer.calls).toEqual([]);
  });
  it('queues ticket work once, after taking the ticket, and reports it', async () => {
    writer = new FakeWriter();
    const queued: Parameters<NonNullable<TicketActionDeps['work']>>[0][] = [];
    const work: TicketActionDeps['work'] = async (input) => {
      queued.push(input);
      return { sessionId: `00000000-0000-7000-8000-00000000000${queued.length}` };
    };
    await inOrg((trx) =>
      trx
        .insertInto('workforce.employee_repos')
        .values(['web', 'api'].map((repo) => ({ org_id: ctx.orgId, member_id: nova.id, repo })))
        .execute(),
    );
    const message = await ask('@Nova can you do PF-1 in the web repo?');
    llm.next.push({
      act: true,
      confidence: 0.9,
      reason: 'Asked to do it',
      actions: [
        step({ kind: 'work' }),
        step({ kind: 'work' }),
        step({ kind: 'transition', to_status: 'In Progress' }),
      ],
    });
    const r = await runTicketActions(deps({ work }), {
      ...request(message),
      thread: [{ sender: 'Raj Kumar', text: 'PF-1 is the snapshot widget' }],
      repoHints: ['web'],
    });
    expect(llm.requests.at(-1)!.input).not.toContain('Can you write code');
    // It is told where it writes code, and that someone else's ticket doesn't stop it.
    expect(llm.requests.at(-1)!.input).toContain(
      'You write code in these repositories (you have their code): api, web.',
    );
    expect(llm.requests.at(-1)!.instructions).toContain(
      'A ticket assigned to someone else does not stop you',
    );
    expect(writer.calls.map((c) => c.op)).toEqual(['transition']);
    expect(queued).toHaveLength(1);
    expect(queued[0]).toMatchObject({
      issueKey: 'PF-1',
      repoHints: ['web'],
      messageId: message.id,
    });
    expect(queued[0]!.request).toContain('Raj Kumar: PF-1 is the snapshot widget');
    expect(queued[0]!.request).toContain('Mia Wong (the request): @Nova can you do PF-1');
    expect(r.workIds).toEqual(['00000000-0000-7000-8000-000000000001']);
    expect(r.notes[0]).toContain('started the work on PF-1');
    // A retried message reports the same work and queues nothing new.
    const again = await runTicketActions(deps({ work }), request(message));
    expect(again.workIds).toEqual(r.workIds);
    expect(queued).toHaveLength(1);
  });

  it('a QA engineer tests the ticket: told what work means for it, and reports it as testing', async () => {
    writer = new FakeWriter();
    const queued: Parameters<NonNullable<TicketActionDeps['work']>>[0][] = [];
    const work: TicketActionDeps['work'] = async (input) => {
      queued.push(input);
      return { sessionId: '00000000-0000-7000-8000-0000000000aa' };
    };
    const message = await ask('@Nova can you test PF-1?');
    llm.next.push({
      act: true,
      confidence: 0.9,
      reason: 'Asked to test it',
      actions: [step({ kind: 'work' })],
    });
    const r = await runTicketActions(deps({ work }), { ...request(message), work: 'qa' });
    const input = llm.requests.at(-1)!.input;
    expect(input).toContain(', a QA engineer.');
    expect(input).toContain('do not assign it to yourself and do not move it');
    expect(writer.calls).toEqual([]);
    expect(queued).toHaveLength(1);
    expect(r.notes[0]).toContain('started testing PF-1: end-to-end tests on its pull request');
  });

  it('says why when it cannot write code, and leaves the ticket as it was', async () => {
    writer = new FakeWriter();
    const message = await ask('@Nova please fix PF-1');
    llm.next.push({
      act: true,
      confidence: 0.9,
      reason: 'Asked to fix it',
      actions: [
        step({ kind: 'assign_to_me' }),
        step({ kind: 'transition', to_status: 'In Progress' }),
        step({ kind: 'comment', comment: 'I have started on this.', mention: ['Raj Kumar'] }),
        step({ kind: 'work' }),
      ],
    });
    const none = await runTicketActions(deps(), request(message));
    // It can't write code: no repositories are named to it.
    expect(llm.requests.at(-1)!.input).not.toContain('You write code in');
    expect(llm.requests.at(-1)!.instructions).toContain('Never comment that you have started');
    expect(none.workIds).toEqual([]);
    // Nothing on the ticket says the work started: not taken, not moved, no comment.
    expect(writer.calls).toEqual([]);
    expect(none.outcomes.map((o) => [o.kind, o.status])).toEqual([
      ['work', 'skipped'],
      ['assign', 'skipped'],
      ['transition', 'skipped'],
      ['comment', 'skipped'],
    ]);
    expect(none.notes.join(' ')).toContain('do PF-1 (write the code) (you cannot write code yet');
    expect(none.notes.join(' ')).toContain('You did NOT start the work on PF-1');

    // Docker down: the queue says so, and the reason reaches the reply.
    const message3 = await ask('@Nova please fix PF-1 now');
    llm.next.push({
      act: true,
      confidence: 0.9,
      reason: 'Asked to fix it',
      actions: [step({ kind: 'work' })],
    });
    const down = await runTicketActions(
      deps({
        work: async () => ({
          reason:
            'the place where you run code (Docker on the worker machine) is not running; an admin needs to start it, then ask again',
        }),
      }),
      request(message3),
    );
    expect(down.notes.join(' ')).toContain('Docker on the worker machine) is not running');
    const message2 = await ask('@Nova please fix PF-1 again');
    llm.next.push({
      act: true,
      confidence: 0.9,
      reason: 'Asked to fix it',
      actions: [step({ kind: 'work' })],
    });
    const limited = await runTicketActions(
      deps({
        work: async () => ({ reason: 'you reached your limit of 5 pieces of ticket work a day' }),
      }),
      request(message2),
    );
    expect(limited.notes.join(' ')).toContain('limit of 5 pieces of ticket work a day');

    // Busy with another ticket: queued, and the reply says so instead of claiming it started.
    const message4 = await ask('@Nova can you do PF-1 next?');
    llm.next.push({
      act: true,
      confidence: 0.9,
      reason: 'Asked to do it',
      actions: [step({ kind: 'work' })],
    });
    const busy = await runTicketActions(
      deps({
        work: async () => ({ sessionId: '00000000-0000-7000-8000-0000000000bb', behind: 'PF-9' }),
      }),
      request(message4),
    );
    expect(busy.workIds).toEqual(['00000000-0000-7000-8000-0000000000bb']);
    const said = busy.notes.join(' ');
    expect(said).toContain('queued PF-1: you are working on PF-9 right now');
    expect(said).toContain("you'll pick PF-1 up as soon as that's done");
    expect(said).not.toContain('started the work on PF-1');
  });
});
