import { Writable } from 'node:stream';
import { createDb, createMigrator, withTenant, type Member } from '@aiw/db';
import { createLogger } from '@aiw/logger';
import type { ActorContext } from '@aiw/platform';
import { addPerson, hireEmployee, registerOrganization } from '@aiw/workforce';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { followUpOverdueQuestions, remindColleagues } from './channels/delivery';
import { LlmError, type StructuredLlm, type StructuredRequest } from './llm';
import { listInbox, recordInbound, type InboundInput } from './messages';
import { processMessage } from './process';
import type { WorkQueue } from './tickets/actions';
import type { Ticket, TicketReader } from './tickets/types';

/** A fake ticket tracker named Jira. */
const tracker = (over: Partial<TicketReader> = {}): TicketReader => ({
  provider: 'jira',
  name: 'Jira',
  site: 'example.atlassian.net',
  allows: () => true,
  keysIn: (t) => [...new Set(t.toUpperCase().match(/\b[A-Z][A-Z0-9_]{0,19}-\d{1,9}\b/g) ?? [])],
  getTicket: async () => null,
  search: async () => [],
  ...over,
});

const url = process.env.TEST_DATABASE_URL;
const silent = createLogger({
  service: 'test',
  destination: new Writable({ write: (_c, _e, cb) => cb() }),
});

/** Returns whatever the test queues, and keeps the prompts it was sent. */
class FakeLlm implements StructuredLlm {
  readonly model = 'fake-model';
  readonly requests: StructuredRequest[] = [];
  next: unknown[] = [];
  replies: unknown[] = [];
  async generate(request: StructuredRequest) {
    this.requests.push(request);
    const out =
      request.name === 'chat_reply'
        ? (this.replies.shift() ?? { reply: 'Not sure yet.', answered: 'no', used_sources: [] })
        : this.next.shift();
    if (out instanceof Error) throw out;
    return {
      text: typeof out === 'string' ? out : JSON.stringify(out),
      model: this.model,
      inputTokens: 100,
      outputTokens: 20,
      latencyMs: 5,
    };
  }
}

const none = { ticket_keys: [], repos: [], people: [], urls: [] };

const answer = (over: Record<string, unknown> = {}) => ({
  intent: 'question',
  addressed_to_me: 'implicit',
  should_respond: true,
  urgency: 'later',
  needs: ['tickets'],
  references: { ticket_keys: ['WEB-12'], repos: [], people: [], urls: [] },
  summary: 'Asks about WEB-12',
  confidence: 0.85,
  reason: 'Asks Nova directly',
  ...over,
});

describe.skipIf(!url)('processing messages', () => {
  const db = createDb({ connectionString: url ?? 'postgres://unused', logger: silent });
  const run = Date.now().toString(36);
  const domain = `engine-${run}.test`;
  const llm = new FakeLlm();
  let admin: Member;
  let nova: Member;
  let ctx: ActorContext;
  let n = 0;
  const inOrg = <T>(fn: Parameters<typeof withTenant<T>>[2]) => withTenant(db, ctx.orgId, fn);

  const receive = (over: Partial<InboundInput> = {}) =>
    inOrg((trx) =>
      recordInbound(trx, {
        orgId: ctx.orgId,
        employeeId: nova.id,
        source: 'simulated',
        externalId: `ext-${run}-${++n}`,
        threadKey: null,
        spaceName: 'spaces/team',
        spaceType: 'space',
        senderEmail: `mia@${domain}`,
        senderName: 'Mia',
        subject: null,
        body: 'Nova, what is the status of WEB-12?',
        mentions: [],
        to: [],
        cc: [],
        sentAt: new Date(),
        ...over,
      }),
    );

  beforeAll(async () => {
    const up = await createMigrator(db as never).migrateToLatest();
    if (up.error) throw up.error;
    const reg = await registerOrganization(db, {
      subject: `test:engine-${run}`,
      email: `owner@${domain}`,
      displayName: 'Owner',
      orgName: 'Engine Co',
      domain,
      requestId: 'req-setup',
    });
    admin = reg.member;
    ctx = { orgId: reg.organization.id, actorMemberId: admin.id, requestId: 'req-test' };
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
    await inOrg((trx) =>
      addPerson(trx, ctx, admin, {
        displayName: 'Mia',
        email: `mia@${domain}`,
        title: null,
        role: 'member',
        orgUnitId: null,
        managerId: null,
      }),
    );
  });
  afterAll(() => db.destroy());

  it('stores a delivery once', async () => {
    const first = await receive({ externalId: `dup-${run}` });
    const again = await receive({ externalId: `dup-${run}`, body: 'changed' });
    expect(first.duplicate).toBe(false);
    expect(again).toMatchObject({
      duplicate: true,
      message: { id: first.message.id, body: first.message.body },
    });
    expect(first.message.sender_member_id).not.toBeNull();
  });

  it('classifies, decides and saves why', async () => {
    const { message } = await receive({ mentions: [`nova@${domain}`] });
    llm.next.push(answer());
    const result = await processMessage({ db, llm, logger: silent }, ctx.orgId, message.id);
    expect(result.facts).toMatchObject({ explicitly_mentioned: true, sender_is_member: true });
    expect(result.classification?.addressed_to_me).toBe('explicit_mention');
    expect(result.corrections).toHaveLength(1);
    expect(result.decision).toMatchObject({
      action: 'reply',
      needs: ['tickets'],
      model: 'fake-model',
      input_tokens: 100,
      error_code: null,
    });
    expect(result.message.status).toBe('decided');
    expect(llm.requests[0]?.input).toContain('<message>\nNova, what is the status of WEB-12?');
    // Jira is needed, so a "looking into it" note goes first, then the drafted reply.
    expect(result.replies.map((r) => [r.kind, r.status])).toEqual([
      ['ack', 'draft'],
      ['reply', 'draft'],
    ]);
    expect(llm.requests[1]?.input).toContain('cannot look these up: the ticket tracker');
    expect(result.memory?.kind).toBe('message');

    const again = await processMessage({ db, llm, logger: silent }, ctx.orgId, message.id);
    expect(again.alreadyDecided).toBe(true);
    expect(again.replies).toHaveLength(2);
    expect(llm.requests).toHaveLength(2);
  });

  it('takes on no model work while paused or over the monthly token limit', async () => {
    const setOrg = (values: {
      ai_paused_at?: Date | null;
      ai_paused_reason?: string | null;
      monthly_token_limit?: number | null;
    }) =>
      db.updateTable('workforce.organizations').set(values).where('id', '=', ctx.orgId).execute();
    const setNova = (values: {
      status: Member['status'];
      suspension_reason: Member['suspension_reason'];
    }) => db.updateTable('workforce.members').set(values).where('id', '=', nova.id).execute();
    const before = llm.requests.length;
    try {
      await setOrg({ ai_paused_at: new Date(), ai_paused_reason: 'beta check' });
      const paused = await receive({ mentions: [`nova@${domain}`] });
      const p = await processMessage({ db, llm, logger: silent }, ctx.orgId, paused.message.id);
      expect(p.decision.action).toBe('remember');
      expect(p.decision.reasons[0]).toContain(
        'AI work is paused for this organization (beta check)',
      );
      expect(p.replies).toHaveLength(0);

      await setOrg({ ai_paused_at: null, ai_paused_reason: null, monthly_token_limit: 0 });
      const over = await receive({ mentions: [`nova@${domain}`] });
      const o = await processMessage({ db, llm, logger: silent }, ctx.orgId, over.message.id);
      expect(o.decision.action).toBe('remember');
      expect(o.decision.reasons[0]).toMatch(
        /This month's AI usage limit is reached \(\d[\d,]* of 0 tokens\)/,
      );
      expect(llm.requests.length).toBe(before);

      // A suspended employee takes on no work either, and says why.
      await setOrg({ monthly_token_limit: 50_000_000 });
      await setNova({ status: 'suspended', suspension_reason: 'manual' });
      const held = await receive({ mentions: [`nova@${domain}`] });
      const h = await processMessage({ db, llm, logger: silent }, ctx.orgId, held.message.id);
      expect(h.decision.action).toBe('remember');
      expect(h.decision.reasons[0]).toContain('Nova is suspended by an admin');
      expect(h.replies).toHaveLength(0);
      expect(llm.requests.length).toBe(before);
    } finally {
      await setOrg({ ai_paused_at: null, ai_paused_reason: null, monthly_token_limit: 50_000_000 });
      await setNova({ status: nova.status, suspension_reason: null });
    }
  });

  it('answers an email in one signed reply, without a "looking into it" email', async () => {
    const { message } = await receive({
      source: 'gmail',
      spaceType: 'email',
      spaceName: null,
      threadKey: `gmail-thread-${run}`,
      replyThread: `gmail-thread-${run}`,
      subject: 'WEB-12 status',
      body: 'Hi Nova, where is WEB-12?',
      to: [`nova@${domain}`],
    });
    llm.next.push(answer());
    llm.replies.push({ reply: 'Hi Mia,\nWEB-12 is in review.', answered: 'yes', used_sources: [] });
    const before = llm.requests.length;
    const result = await processMessage({ db, llm, logger: silent }, ctx.orgId, message.id);
    expect(result.facts).toMatchObject({ recipient_role: 'to' });
    expect(result.replies.map((r) => [r.kind, r.status])).toEqual([['reply', 'queued']]);
    expect(result.replies[0]!.body).toBe('Hi Mia,\nWEB-12 is in review.\n\nNova');
    const prompt = llm.requests[before + 1]!.input;
    expect(prompt).toContain('Channel: email');
    expect(prompt).toContain('an email with the subject "WEB-12 status"');
  });

  it('answers questions about people from the org chart', async () => {
    const { message } = await receive({
      spaceType: 'direct',
      spaceName: null,
      body: 'Nova, who is your manager?',
    });
    llm.next.push(
      answer({
        needs: ['people_directory'],
        references: { ticket_keys: [], repos: [], people: [], urls: [] },
      }),
    );
    llm.replies.push({
      reply: 'No manager is set for me yet.',
      answered: 'yes',
      used_sources: [1],
    });
    const before = llm.requests.length;
    const result = await processMessage({ db, llm, logger: silent }, ctx.orgId, message.id);
    const prompt = llm.requests[before + 1]!.input;
    expect(prompt).toContain('(org chart person) You: Nova');
    expect(prompt).not.toContain('cannot look these up');
    expect(result.replies.map((r) => r.kind)).toEqual(['reply']);
    expect(JSON.parse(JSON.stringify(result.replies[0]!.sources))).toEqual([
      expect.objectContaining({ source: 'org_chart', label: 'Nova' }),
    ]);
  });

  it('answers from memory the asker could see, citing only real sources', async () => {
    const earlier = await receive({ body: 'Heads up: the checkout redesign ships on 4 December' });
    llm.next.push(
      answer({ intent: 'fyi', addressed_to_me: 'not_addressed', should_respond: false, needs: [] }),
    );
    await processMessage({ db, llm, logger: silent }, ctx.orgId, earlier.message.id);

    const { message } = await receive({ body: 'Nova, when does the checkout redesign ship?' });
    llm.next.push(answer({ needs: ['memory'] }));
    llm.replies.push({
      reply: 'Mia said it ships on 4 December.',
      answered: 'yes',
      used_sources: [1, 9],
    });
    const result = await processMessage({ db, llm, logger: silent }, ctx.orgId, message.id);
    const prompt = llm.requests.at(-1)!.input;
    expect(prompt).toContain('[1] (message');
    expect(prompt).toContain('checkout redesign ships on 4 December');
    expect(prompt).not.toContain('when does the checkout redesign ship?\n</sources>');
    expect(result.replies).toHaveLength(1);
    expect(result.replies[0]).toMatchObject({ kind: 'reply', answered: 'yes', status: 'draft' });
    expect(result.replies[0]!.sources).toHaveLength(1);
  });

  it('does ticket work it is asked for, then confirms it with @mentions', async () => {
    const ticket: Ticket = {
      key: 'PF-77',
      url: 'https://example.atlassian.net/browse/PF-77',
      type: 'Story',
      summary: 'Snapshot widget',
      status: 'To Do',
      statusCategory: 'To Do',
      assignee: null,
      reporter: { id: 'acc-mia', name: 'Mia' },
      commenters: [],
      priority: null,
      created: null,
      updated: null,
      due: null,
      labels: [],
      parent: null,
      sprint: null,
      description: '',
      comments: [],
    };
    const done: string[] = [];
    const tickets = tracker({ getTicket: async () => ticket });
    const ticketWriter = {
      ...tickets,
      me: async () => ({ id: 'acc-nova', name: 'Nova', email: null }),
      recentlyUpdated: async () => [],
      listComments: async () => [],
      findUser: async () => null,
      transitions: async () => [{ id: '21', name: 'Start', to: 'In Progress' }],
      transition: async (key: string) => void done.push(`move ${key}`),
      comment: async (key: string) => {
        done.push(`comment ${key}`);
        return { id: 'c' };
      },
      assign: async (key: string) => void done.push(`assign ${key}`),
    };
    const { message } = await receive({
      source: 'google_chat',
      body: 'Nova, can you pick up PF-77 and let Mia know?',
      mentions: [`nova@${domain}`],
    });
    llm.next.push(
      answer({
        intent: 'work_request',
        needs: ['tickets'],
        references: { ticket_keys: ['PF-77'], repos: [], people: [], urls: [] },
      }),
      {
        act: true,
        confidence: 0.9,
        reason: 'Pick it up',
        actions: [
          { kind: 'assign_to_me', key: 'PF-77', comment: '', mention: [], to_status: '' },
          {
            kind: 'comment',
            key: 'PF-77',
            comment: 'Picked this up.',
            mention: ['Mia'],
            to_status: '',
          },
        ],
      },
    );
    llm.replies.push({
      reply: 'Done, I took PF-77 and told @Mia.',
      answered: 'yes',
      used_sources: [],
    });
    const before = llm.requests.length;
    const result = await processMessage(
      { db, llm, tickets, ticketWriter, logger: silent },
      ctx.orgId,
      message.id,
    );
    expect(result.decision.action).toBe('reply');
    expect(done).toEqual(['assign PF-77', 'comment PF-77']);
    const prompt = llm.requests[before + 2]!.input;
    expect(prompt).toContain(
      'Jira changes you made just now: assigned PF-77 to yourself; commented on PF-77, mentioning Mia.',
    );
    expect(prompt).toContain('People you can @mention: Mia');
    const reply = result.replies.find((r) => r.kind === 'reply')!;
    // In a shared space it mentions the sender; Mia is the sender here, already mentioned.
    expect(reply.body).toBe('Done, I took PF-77 and told @Mia.');
    expect(reply.mentions).toEqual([{ name: 'Mia', email: `mia@${domain}`, handles: {} }]);
  });

  it('asks for a ticket when asked to work without one, and starts the work once it is named', async () => {
    const ticket = (key: string): Ticket => ({
      key,
      url: `https://example.atlassian.net/browse/${key}`,
      type: 'Story',
      summary: 'Dark mode toggle',
      status: 'To Do',
      statusCategory: 'To Do',
      assignee: null,
      reporter: { id: 'acc-mia', name: 'Mia' },
      commenters: [],
      priority: null,
      created: null,
      updated: null,
      due: null,
      labels: [],
      parent: null,
      sprint: null,
      description: '',
      comments: [],
    });
    const tickets = tracker({
      getTicket: async (key) => (key === 'PF-9870' ? ticket(key) : null),
    });
    const ticketWriter = {
      ...tickets,
      me: async () => ({ id: 'acc-nova', name: 'Nova', email: null }),
      recentlyUpdated: async () => [],
      listComments: async () => [],
      findUser: async () => null,
      transitions: async () => [],
      transition: async () => {},
      comment: async () => ({ id: 'c' }),
      assign: async () => {},
    };
    const queued: Parameters<WorkQueue>[0][] = [];
    const work: WorkQueue = async (r) => {
      queued.push(r);
      return { sessionId: '00000000-0000-7000-8000-000000000001' };
    };
    const deps = { db, llm, tickets, ticketWriter, work, logger: silent };
    const thread = `spaces/dark-${run}`;
    const requests = async () =>
      inOrg((trx) =>
        trx
          .selectFrom('conversations.ticket_requests')
          .selectAll()
          .where('employee_id', '=', nova.id)
          .where('request', 'like', '%dark mode%')
          .execute(),
      );

    // 1. Work without a ticket: it asks for one instead of acknowledging.
    const asked = await receive({
      source: 'google_chat',
      spaceName: thread,
      body: 'Nova, please build a dark mode toggle on the settings page',
      mentions: [`nova@${domain}`],
    });
    llm.next.push(answer({ intent: 'work_request', needs: [], references: none }));
    llm.replies.push({
      reply: 'Happy to. Which Jira ticket is this?',
      answered: 'yes',
      used_sources: [],
    });
    let before = llm.requests.length;
    const first = await processMessage(deps, ctx.orgId, asked.message.id);
    expect(first.decision.action).toBe('reply');
    expect(first.decision.reasons[0]).toMatch(/without a ticket: asking for the ticket/);
    expect(llm.requests[before + 1]!.input).toContain('You work only from a Jira ticket');
    expect(queued).toHaveLength(0);
    expect(await requests()).toMatchObject([{ status: 'waiting', requester: 'Mia' }]);

    // 2. A ticket that cannot be found: it says so, and keeps waiting.
    const wrong = await receive({ source: 'google_chat', spaceName: thread, body: 'PF-1234' });
    llm.next.push(answer({ intent: 'fyi', needs: [], references: none }));
    llm.replies.push({ reply: 'I cannot find PF-1234.', answered: 'yes', used_sources: [] });
    before = llm.requests.length;
    const missing = await processMessage(deps, ctx.orgId, wrong.message.id);
    expect(missing.decision.reasons[0]).toMatch(/Names the ticket \(PF-1234\)/);
    expect(llm.requests.at(-1)!.input).toContain('could not find that ticket');
    expect(queued).toHaveLength(0);
    expect((await requests())[0]!.status).toBe('waiting');

    // 3. The ticket, in any case and without mentioning Nova: the work starts on it.
    const named = await receive({
      source: 'google_chat',
      spaceName: thread,
      body: 'sorry, it is pf-9870',
    });
    llm.next.push(answer({ intent: 'fyi', needs: [], references: none }), {
      act: true,
      confidence: 0.9,
      reason: 'The ticket for the dark mode work',
      actions: [
        { kind: 'assign_to_me', key: 'PF-9870', comment: '', mention: [], to_status: '' },
        { kind: 'work', key: 'PF-9870', comment: '', mention: [], to_status: '' },
      ],
    });
    llm.replies.push({ reply: 'Starting on PF-9870 now.', answered: 'yes', used_sources: [] });
    before = llm.requests.length;
    const started = await processMessage(deps, ctx.orgId, named.message.id);
    expect(started.decision.action).toBe('reply');
    const plan = llm.requests.find((r, i) => i >= before && r.name === 'ticket_actions')!;
    expect(plan.input).toContain('<earlier_request>');
    expect(plan.input).toContain('dark mode toggle on the settings page');
    expect(queued).toMatchObject([{ issueKey: 'PF-9870' }]);
    expect(queued[0]!.request).toContain(
      'Mia (the request): Nova, please build a dark mode toggle',
    );
    expect(started.workIds).toEqual(['00000000-0000-7000-8000-000000000001']);
    expect(await requests()).toMatchObject([
      { status: 'started', issue_key: 'PF-9870', started_by: named.message.id },
    ]);
  });

  it('answers a Jira comment about its own ticket, @mentioning the commenter', async () => {
    const asked: string[] = [];
    const tickets = tracker({
      getTicket: async (key) => {
        asked.push(key);
        return null;
      },
    });
    const { message } = await receive({
      source: 'jira',
      externalId: `PF-88/comment/${run}`,
      threadKey: 'jira:PF-88',
      replyThread: 'PF-88',
      spaceName: 'jira:PF-88',
      spaceType: 'space',
      senderExternalId: 'acc-mia',
      body: '@Nova what is left here?',
      mentions: [`nova@${domain}`],
    });
    llm.next.push(
      answer({ needs: [], references: { ticket_keys: [], repos: [], people: [], urls: [] } }),
    );
    llm.replies.push({ reply: 'Only QA is left.', answered: 'yes', used_sources: [] });
    const before = llm.requests.length;
    const result = await processMessage(
      { db, llm, tickets, logger: silent },
      ctx.orgId,
      message.id,
    );
    expect(asked).toEqual(['PF-88']);
    expect(llm.requests[before + 1]!.input).toContain('Channel: Jira comment');
    // One reply, no "looking into it" comment, starting with the commenter's mention.
    expect(result.replies.map((r) => r.kind)).toEqual(['reply']);
    expect(result.replies[0]!.body).toBe('@Mia Only QA is left.');
    expect(result.replies[0]!.mentions).toEqual([
      { name: 'Mia', email: `mia@${domain}`, handles: { jira: 'acc-mia' } },
    ]);
  });

  it('answers ticket questions from Jira', async () => {
    const tickets = tracker({
      allows: (k) => k.startsWith('WEB-'),
      getTicket: async (key) => ({
        key,
        url: `https://example.atlassian.net/browse/${key}`,
        type: 'Task',
        summary: 'Payments review',
        status: 'In Review',
        statusCategory: 'In Progress',
        assignee: { id: 'acc-mia', name: 'Mia' },
        reporter: { id: 'acc-raj', name: 'Raj' },
        priority: 'High',
        created: null,
        updated: '2026-11-25T10:00:00.000+0000',
        due: null,
        labels: [],
        parent: null,
        sprint: null,
        description: '',
        comments: [],
        commenters: [],
      }),
    });
    const { message } = await receive({ mentions: [`nova@${domain}`] });
    llm.next.push(answer());
    llm.replies.push({
      reply: 'WEB-12 is in review with Mia.',
      answered: 'yes',
      used_sources: [1],
    });
    const result = await processMessage(
      { db, llm, tickets, logger: silent },
      ctx.orgId,
      message.id,
    );
    const prompt = llm.requests.at(-1)!.input;
    expect(prompt).toContain('[1] (Jira ticket WEB-12, 2026-11-25) WEB-12 (Task): Payments review');
    expect(prompt).not.toContain('cannot look these up');
    const reply = result.replies.find((r) => r.kind === 'reply')!;
    expect(reply.sources).toEqual([
      expect.objectContaining({
        source: 'ticket',
        id: 'WEB-12',
        url: 'https://example.atlassian.net/browse/WEB-12',
      }),
    ]);
  });

  it('understands follow-ups from the conversation, including its own replies', async () => {
    const asked: string[] = [];
    const tickets = tracker({
      getTicket: async (key) => {
        asked.push(key);
        return null;
      },
    });
    const space = { spaceName: 'spaces/follow-up', spaceType: 'space' as const };
    const first = await receive({
      ...space,
      body: 'who is working on PF-7614?',
      mentions: [`nova@${domain}`],
    });
    llm.next.push(
      answer({ references: { ticket_keys: ['PF-7614'], repos: [], people: [], urls: [] } }),
    );
    llm.replies.push({
      reply: 'PF-7614 is assigned to Chirag.',
      answered: 'yes',
      used_sources: [],
    });
    await processMessage({ db, llm, tickets, logger: silent }, ctx.orgId, first.message.id);

    const next = await receive({ ...space, body: 'tell me what needs to be done in this ticket' });
    llm.next.push(
      answer({
        addressed_to_me: 'implicit',
        references: { ticket_keys: [], repos: [], people: [], urls: [] },
      }),
    );
    const result = await processMessage(
      { db, llm, tickets, logger: silent },
      ctx.orgId,
      next.message.id,
    );
    expect(result.facts.in_my_thread).toBe(true);
    const classifierPrompt = llm.requests.at(-2)!.input;
    expect(classifierPrompt).toContain('Mia: who is working on PF-7614?');
    expect(classifierPrompt).toContain('Nova: @Mia PF-7614 is assigned to Chirag.');
    expect(asked.at(-1)).toBe('PF-7614');
    expect(llm.requests.at(-1)!.input).toContain('PF-7614 was mentioned just before');
  });

  it('keeps messages for others as memory without replying', async () => {
    const { message } = await receive({ body: 'Mia, lunch at 1?' });
    llm.next.push(
      answer({
        intent: 'social',
        addressed_to_me: 'not_addressed',
        should_respond: false,
        needs: [],
      }),
    );
    const result = await processMessage({ db, llm, logger: silent }, ctx.orgId, message.id);
    expect(result.decision.action).toBe('remember');
  });

  it('answers another AI employee once, then only remembers, so the two cannot loop', async () => {
    await inOrg((trx) =>
      hireEmployee(trx, ctx, admin, {
        displayName: 'Vinay',
        roleKey: 'backend_engineer',
        title: null,
        orgUnitId: null,
        managerId: null,
        instructions: '',
        email: `vinay@${domain}`,
      }),
    );
    const social = answer({
      intent: 'social',
      addressed_to_me: 'implicit',
      needs: [],
      references: none,
      summary: 'Says hi',
    });
    const fromVinay = (body: string) =>
      receive({ senderEmail: `vinay@${domain}`, senderName: 'Vinay', spaceType: 'direct', body });

    const first = await fromVinay('Hey, I am here!');
    llm.next.push(social);
    const r1 = await processMessage({ db, llm, logger: silent }, ctx.orgId, first.message.id);
    expect(r1.decision.action).toBe('reply');

    // It already answered Vinay: no reply, and no model call either.
    const before = llm.requests.length;
    const second = await fromVinay('Glad you are here, Nova!');
    const r2 = await processMessage({ db, llm, logger: silent }, ctx.orgId, second.message.id);
    expect(r2.decision.action).toBe('remember');
    expect(r2.decision.reasons[0]).toContain('From another AI employee (Vinay)');
    expect(r2.replies).toEqual([]);
    expect(llm.requests.length).toBe(before);

    // A person is never limited this way.
    const fromMia = await receive({ spaceType: 'direct', body: 'Hi Nova' });
    llm.next.push(social);
    const r3 = await processMessage({ db, llm, logger: silent }, ctx.orgId, fromMia.message.id);
    expect(r3.decision.action).toBe('reply');
  });

  it('asks a colleague who would know, passes their answer on, and follows up when none comes', async () => {
    const raj = await inOrg((trx) =>
      addPerson(trx, ctx, admin, {
        displayName: 'Raj',
        email: `raj@${domain}`,
        title: 'Release manager',
        role: 'member',
        orgUnitId: null,
        managerId: null,
      }),
    );
    const question = (body: string) => receive({ spaceType: 'direct', body });
    const asks = (q: string) => ({
      reply: "I don't know yet, I'm checking with Raj and will come back to you.",
      answered: 'no',
      used_sources: [],
      ask: { colleague: 'Raj', question: q },
    });
    const classified = answer({ addressed_to_me: 'direct_message', needs: [] });

    // Without Google Chat it can't ask anyone, so no one is offered.
    const before = await question('When does WEB-12 ship?');
    llm.next.push(classified);
    const r0 = await processMessage({ db, llm, logger: silent }, ctx.orgId, before.message.id);
    expect(r0.replies.map((r) => r.kind)).toEqual(['reply']);
    expect(llm.requests.at(-1)!.input).not.toContain('Colleagues you can ask');

    await inOrg((trx) =>
      trx
        .insertInto('workforce.external_identities')
        .values({
          org_id: ctx.orgId,
          member_id: nova.id,
          provider: 'google_workspace',
          provider_user_id: `nova-${run}`,
          email_address: `nova@${domain}`,
          hosted_domain: domain,
          granted_scopes: ['https://www.googleapis.com/auth/chat.messages.create'],
          credential_ref: null,
          connected_at: new Date(),
          created_at: new Date(),
          updated_at: new Date(),
          last_verified_at: null,
          last_error: null,
          disconnected_at: null,
          created_by: null,
        })
        .execute(),
    );

    const asked = await question('When does WEB-12 ship?');
    llm.next.push(classified);
    llm.replies.push(asks('Mia is asking when WEB-12 ships. Do you know?'));
    const r1 = await processMessage({ db, llm, logger: silent }, ctx.orgId, asked.message.id);
    const prompt = llm.requests.at(-1)!.input;
    expect(prompt).toContain('Colleagues you can ask');
    expect(prompt).toContain('- Raj (Release manager)');
    // Never itself or the person it is answering.
    expect(prompt).not.toMatch(/- (Nova|Mia) \(/);
    expect(r1.replies.map((r) => [r.kind, r.status])).toEqual([
      ['reply', 'draft'],
      ['ask', 'draft'],
    ]);
    const ask = r1.replies[1]!;
    expect(ask.body).toBe('Mia is asking when WEB-12 ships. Do you know?');
    const open = await inOrg((trx) =>
      trx
        .selectFrom('conversations.colleague_questions')
        .selectAll()
        .where('outbound_id', '=', ask.id)
        .executeTakeFirstOrThrow(),
    );
    expect(open).toMatchObject({
      colleague_id: raj.id,
      message_id: asked.message.id,
      status: 'open',
    });

    // Sent in a direct chat with Raj; Raj answers there.
    await inOrg((trx) =>
      trx
        .updateTable('conversations.colleague_questions')
        .set({ space_name: 'spaces/dm-raj', asked_at: new Date() })
        .where('id', '=', open.id)
        .execute(),
    );
    const calls = llm.requests.length;
    const reply = await receive({
      senderEmail: `raj@${domain}`,
      senderName: 'Raj',
      spaceName: 'spaces/dm-raj',
      spaceType: 'direct',
      body: 'It ships on Friday.',
    });
    llm.replies.push({
      reply: 'Raj says WEB-12 ships on Friday.',
      answered: 'yes',
      used_sources: [1],
    });
    const r2 = await processMessage({ db, llm, logger: silent }, ctx.orgId, reply.message.id);
    // Passed on without classifying it and without replying to Raj.
    expect(llm.requests.length).toBe(calls + 1);
    expect(llm.requests.at(-1)!.input).toContain(
      'Raj answered in a direct chat: It ships on Friday.',
    );
    expect(r2.decision.action).toBe('remember');
    expect(r2.decision.reasons[0]).toContain('passed on to Mia');
    expect(r2.replies).toEqual([]);
    const after = await inOrg((trx) =>
      Promise.all([
        trx
          .selectFrom('conversations.colleague_questions')
          .select(['status', 'answer', 'answer_message_id'])
          .where('id', '=', open.id)
          .executeTakeFirstOrThrow(),
        trx
          .selectFrom('conversations.outbound_messages')
          .select(['kind', 'body', 'status'])
          .where('in_reply_to', '=', asked.message.id)
          .orderBy('id')
          .execute(),
      ]),
    );
    expect(after[0]).toEqual({
      status: 'answered',
      answer: 'It ships on Friday.',
      answer_message_id: reply.message.id,
    });
    expect(after[1].at(-1)).toEqual({
      kind: 'update',
      body: 'Raj says WEB-12 ships on Friday.',
      status: 'draft',
    });

    // Asked again, and Raj never answers: Mia hears so after the wait.
    const later = await question('And WEB-13?');
    llm.next.push(classified);
    llm.replies.push(asks('Mia is asking about WEB-13. Do you know?'));
    const r3 = await processMessage({ db, llm, logger: silent }, ctx.orgId, later.message.id);
    const second = r3.replies.find((r) => r.kind === 'ask')!;
    // Halfway through the wait, Raj is reminded once, in the same chat.
    await inOrg((trx) =>
      trx
        .updateTable('conversations.colleague_questions')
        .set({ space_name: 'spaces/dm-raj', asked_at: new Date(Date.now() - 3 * 3_600_000) })
        .where('outbound_id', '=', second.id)
        .execute(),
    );
    await remindColleagues({ db, senders: {}, logger: silent });
    await remindColleagues({ db, senders: {}, logger: silent });
    const reminded = await inOrg((trx) =>
      Promise.all([
        trx
          .selectFrom('conversations.colleague_questions')
          .select(['status', 'reminded_at', 'reminder_outbound_id'])
          .where('outbound_id', '=', second.id)
          .executeTakeFirstOrThrow(),
        trx
          .selectFrom('conversations.outbound_messages')
          .select(['id', 'kind', 'body'])
          .where('in_reply_to', '=', later.message.id)
          .where('kind', '=', 'ask')
          .orderBy('id')
          .execute(),
      ]),
    );
    expect(reminded[0].status).toBe('open');
    expect(reminded[0].reminded_at).not.toBeNull();
    expect(reminded[1]).toHaveLength(2);
    expect(reminded[1][1]!.id).toBe(reminded[0].reminder_outbound_id);
    expect(reminded[1][1]!.body).toBe(
      'Hi Raj, following up on my question from earlier: "Mia is asking about WEB-13. Do you know?" Someone is waiting on the answer, so even a short reply helps.',
    );
    await inOrg((trx) =>
      trx
        .updateTable('conversations.colleague_questions')
        .set({ asked_at: new Date(Date.now() - 5 * 3_600_000) })
        .where('outbound_id', '=', second.id)
        .execute(),
    );
    await followUpOverdueQuestions({ db, senders: {}, logger: silent });
    const expired = await inOrg((trx) =>
      Promise.all([
        trx
          .selectFrom('conversations.colleague_questions')
          .select('status')
          .where('outbound_id', '=', second.id)
          .executeTakeFirstOrThrow(),
        trx
          .selectFrom('conversations.outbound_messages')
          .select(['kind', 'body'])
          .where('in_reply_to', '=', later.message.id)
          .orderBy('id')
          .execute(),
      ]),
    );
    expect(expired[0].status).toBe('expired');
    expect(expired[1].at(-1)).toMatchObject({ kind: 'update' });
    expect(expired[1].at(-1)!.body).toContain("Raj hasn't got back to me yet");

    // Someone not on the list is never asked.
    const odd = await question('Who owns billing?');
    llm.next.push(classified);
    llm.replies.push({
      ...asks('Do you know?'),
      ask: { colleague: 'Someone Else', question: 'Hi?' },
    });
    const r4 = await processMessage({ db, llm, logger: silent }, ctx.orgId, odd.message.id);
    expect(r4.replies.map((r) => r.kind)).toEqual(['reply']);
  });

  it('declines outsiders without calling the model, and audits it', async () => {
    const before = llm.requests.length;
    const { message } = await receive({ senderEmail: 'eve@elsewhere.test', spaceType: 'direct' });
    const result = await processMessage({ db, llm, logger: silent }, ctx.orgId, message.id);
    expect(result.decision.action).toBe('decline');
    expect(llm.requests.length).toBe(before);
    const audit = await inOrg((trx) =>
      trx
        .selectFrom('platform.audit_logs')
        .select('action')
        .where('action', '=', 'message.declined')
        .execute(),
    );
    expect(audit).toHaveLength(1);
  });

  it('leaves the message to retry when the model is down, and asks to clarify when output is bad', async () => {
    const down = await receive({ spaceType: 'direct' });
    llm.next.push(new LlmError('unavailable', 'down'));
    const failed = await processMessage({ db, llm, logger: silent }, ctx.orgId, down.message.id);
    expect(failed.decision).toMatchObject({ error_code: 'unavailable' });
    expect(failed.replies).toEqual([]);
    expect(failed.message.status).toBe('failed');

    llm.next.push(answer({ addressed_to_me: 'direct_message' }));
    const retried = await processMessage({ db, llm, logger: silent }, ctx.orgId, down.message.id);
    expect(retried.decision.action).toBe('reply');
    expect(retried.message.status).toBe('decided');

    const bad = await receive({ spaceType: 'direct' });
    llm.next.push({ intent: 'gossip' });
    const invalid = await processMessage({ db, llm, logger: silent }, ctx.orgId, bad.message.id);
    expect(invalid.decision).toMatchObject({ action: 'reply', error_code: 'invalid_output' });
    expect(invalid.message.status).toBe('decided');
    // It asks the sender itself; nothing waits for a person.
    expect(llm.requests.at(-1)!.input).toContain('Task: clarify');
    expect(invalid.replies.map((r) => r.kind)).toEqual(['reply']);

    // Drafting fails too: an honest short reply goes out instead of silence.
    const again = await receive({ spaceType: 'direct' });
    llm.next.push(answer({ addressed_to_me: 'direct_message', needs: [] }));
    llm.replies.push(new LlmError('timeout', 'slow'));
    const fallback = await processMessage({ db, llm, logger: silent }, ctx.orgId, again.message.id);
    expect(fallback.replies[0]).toMatchObject({
      status: 'draft',
      answered: 'no',
      error_code: 'timeout',
      body: "Sorry, I couldn't look into this just now. Mind asking me again in a few minutes?",
    });
  });

  it('works without a model configured', async () => {
    const { message } = await receive({ spaceType: 'direct' });
    const result = await processMessage({ db, llm: null, logger: silent }, ctx.orgId, message.id);
    expect(result.decision).toMatchObject({ action: 'remember', error_code: 'not_configured' });
    expect(result.replies).toEqual([]);
  });

  it('lists the inbox newest first with decisions', async () => {
    const page = await inOrg((trx) => listInbox(trx, nova.id, { limit: 3 }));
    expect(page.entries).toHaveLength(3);
    expect(page.nextCursor).toBe(page.entries[2]!.message.id);
    expect(page.entries[0]!.decision?.action).toBe('remember');
    const next = await inOrg((trx) =>
      listInbox(trx, nova.id, { limit: 50, before: page.nextCursor! }),
    );
    expect(next.entries.length).toBeGreaterThan(0);
    expect(next.entries.every((e) => e.message.id < page.nextCursor!)).toBe(true);
  });
});
