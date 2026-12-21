import { Writable } from 'node:stream';
import { createDb, createMigrator, withTenant, type Member } from '@aiw/db';
import { createLogger } from '@aiw/logger';
import type { ActorContext } from '@aiw/platform';
import { addPerson, hireEmployee, registerOrganization } from '@aiw/workforce';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { holdForNewer, normalized, quietMs, settleWait, standDownForNewer } from './bursts';
import { currentWork } from './code/current';
import { conversationBlock } from './context';
import type { StructuredLlm, StructuredRequest } from './llm';
import { recordInbound, type InboundInput } from './messages';
import { processMessage } from './process';

const url = process.env.TEST_DATABASE_URL;
const silent = createLogger({
  service: 'test',
  destination: new Writable({ write: (_c, _e, cb) => cb() }),
});

/** Answers every classification as a question for the employee; keeps the prompts. */
class FakeLlm implements StructuredLlm {
  readonly model = 'fake-model';
  readonly requests: StructuredRequest[] = [];
  async generate(request: StructuredRequest) {
    this.requests.push(request);
    const out =
      request.name === 'chat_reply'
        ? {
            reply: 'On it.',
            answered: 'yes',
            used_sources: [],
            ask: { colleague: '', question: '' },
          }
        : {
            intent: 'question',
            addressed_to_me: 'explicit',
            should_respond: true,
            urgency: 'later',
            needs: ['memory'],
            references: { ticket_keys: [], repos: [], people: [], urls: [] },
            summary: 'A question',
            confidence: 0.9,
            reason: 'Asks Nova',
          };
    return {
      text: JSON.stringify(out),
      model: this.model,
      inputTokens: 1,
      outputTokens: 1,
      latencyMs: 1,
    };
  }
  prompts(name: string): string[] {
    return this.requests.filter((r) => r.name === name).map((r) => r.input);
  }
  clear() {
    this.requests.length = 0;
  }
}

describe('reading a conversation', () => {
  it('waits longer for email than for chat, and not at all for others', () => {
    expect(quietMs('google_chat')).toBe(10_000);
    expect(quietMs('gmail')).toBe(120_000);
    expect(quietMs('jira')).toBe(0);
  });

  it('tells the model who is who, and that the new message continues it', () => {
    const block = conversationBlock('Nova', [
      { sender: 'Mia', text: 'can you check PF-1', at: new Date('2026-12-21T13:26:00Z') },
      { sender: 'Nova', text: 'On it.', you: true },
    ]);
    expect(block).toContain('You are Nova, an AI employee');
    expect(block).toContain('[2026-12-21 13:26 UTC] Mia: can you check PF-1');
    expect(block).toContain('- Nova (you): On it.');
    expect(block).toContain('continues this conversation');
    expect(conversationBlock('Nova', [])).toContain('no earlier messages');
  });

  it('compares texts without case, punctuation or the employee name', () => {
    expect(normalized('@Nova, can you check PF-7994?', 'Nova')).toBe('can you check pf-7994');
  });
});

describe.skipIf(!url)('message bursts', () => {
  const db = createDb({ connectionString: url ?? 'postgres://unused', logger: silent });
  const run = Date.now().toString(36);
  const domain = `bursts-${run}.test`;
  const llm = new FakeLlm();
  let nova: Member;
  let mia: Member;
  let ctx: ActorContext;
  let n = 0;
  const inOrg = <T>(fn: Parameters<typeof withTenant<T>>[2]) => withTenant(db, ctx.orgId, fn);
  const deps = () => ({ db, llm, logger: silent });

  const receive = (over: Partial<InboundInput> = {}) =>
    inOrg((trx) =>
      recordInbound(trx, {
        orgId: ctx.orgId,
        employeeId: nova.id,
        source: 'google_chat',
        externalId: `ext-${run}-${++n}`,
        spaceName: `spaces/dm-${run}`,
        spaceType: 'direct',
        senderEmail: `mia@${domain}`,
        senderName: 'Mia',
        subject: null,
        body: 'Nova, can you check PF-7994',
        mentions: [],
        to: [],
        cc: [],
        sentAt: new Date(),
        ...over,
        // A direct chat is one conversation per sender: a thread per test keeps them apart.
        threadKey: over.threadKey ?? over.spaceName ?? null,
      }),
    ).then((r) => r.message);

  const replies = (messageId: string) =>
    inOrg((trx) =>
      trx
        .selectFrom('conversations.outbound_messages')
        .select(['kind', 'status', 'body'])
        .where('in_reply_to', '=', messageId)
        .execute(),
    );
  const row = (id: string) =>
    inOrg((trx) =>
      trx
        .selectFrom('conversations.inbound_messages')
        .select(['status', 'merged_into'])
        .where('id', '=', id)
        .executeTakeFirstOrThrow(),
    );

  beforeAll(async () => {
    const up = await createMigrator(db as never).migrateToLatest();
    if (up.error) throw up.error;
    const reg = await registerOrganization(db, {
      subject: `test:bursts-${run}`,
      email: `owner@${domain}`,
      displayName: 'Owner',
      orgName: 'Bursts Co',
      domain,
      requestId: 'req-setup',
    });
    ctx = { orgId: reg.organization.id, actorMemberId: reg.member.id, requestId: 'req-test' };
    nova = await inOrg((trx) =>
      hireEmployee(trx, ctx, reg.member, {
        displayName: 'Nova',
        roleKey: 'frontend_engineer',
        title: null,
        orgUnitId: null,
        managerId: null,
        instructions: '',
        email: `nova@${domain}`,
      }),
    );
    mia = await inOrg((trx) =>
      addPerson(trx, ctx, reg.member, {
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

  it('waits for the sender to stop typing', async () => {
    const m = await receive({ spaceName: `spaces/wait-${run}` });
    const now = new Date(new Date(m.received_at).getTime() + 4_000);
    expect(await settleWait(db, ctx.orgId, m.id, now)).toBe(6_000);
    const later = new Date(new Date(m.received_at).getTime() + 30_000);
    expect(await settleWait(db, ctx.orgId, m.id, later)).toBe(0);
    const test = await receive({ source: 'simulated', spaceName: `spaces/wait-${run}` });
    expect(await settleWait(db, ctx.orgId, test.id)).toBe(0);
  });

  it('reads three messages sent seconds apart as one, and answers once', async () => {
    const space = `spaces/burst-${run}`;
    const a = await receive({ spaceName: space, body: 'Nova, can you check PF-7994' });
    const b = await receive({ spaceName: space, body: 'the login page one' });
    const c = await receive({ spaceName: space, body: 'use the staging branch' });

    // Each wakes after its quiet time: the first two find a newer one and stand down.
    expect((await standDownForNewer(db, ctx.orgId, a.id, silent)).mergedInto).toBe(c.id);
    expect((await standDownForNewer(db, ctx.orgId, b.id, silent)).mergedInto).toBe(c.id);
    expect((await standDownForNewer(db, ctx.orgId, c.id, silent)).mergedInto).toBeNull();
    expect(await row(a.id)).toEqual({ status: 'decided', merged_into: c.id });
    expect(await row(b.id)).toEqual({ status: 'decided', merged_into: c.id });

    llm.clear();
    const result = await processMessage(deps(), ctx.orgId, c.id);
    expect(result.decision.action).toBe('reply');
    const [classified] = llm.prompts('classification');
    expect(classified).toContain(
      'Nova, can you check PF-7994\nthe login page one\nuse the staging branch',
    );
    // Not shown twice: they are the message, not the conversation before it.
    expect(classified).toContain('no earlier messages');
    expect(llm.prompts('chat_reply')).toHaveLength(1);
    expect(await replies(a.id)).toEqual([]);
    expect(await replies(b.id)).toEqual([]);
    expect((await replies(c.id)).filter((r) => r.kind === 'reply')).toHaveLength(1);
  });

  it('holds a reply when they wrote again while it was written', async () => {
    const space = `spaces/hold-${run}`;
    const first = await receive({ spaceName: space, body: 'Nova, which branch is PF-12 on?' });
    await processMessage(deps(), ctx.orgId, first.id);
    const reply = async (id: string) => (await replies(id)).find((r) => r.kind === 'reply');
    expect((await reply(first.id))?.status).toBe('queued');

    const second = await receive({ spaceName: space, body: 'and is it merged yet?' });
    expect(await holdForNewer(db, ctx.orgId, first.id, silent)).toEqual({
      held: 1,
      mergedInto: second.id,
    });
    expect((await reply(first.id))?.status).toBe('held');

    llm.clear();
    await processMessage(deps(), ctx.orgId, second.id);
    const [prompt] = llm.prompts('chat_reply');
    expect(prompt).toContain('Nova, which branch is PF-12 on?\nand is it merged yet?');
    // The held reply never went out, so it is not shown as said.
    expect(prompt).not.toContain('Nova (you): On it.');

    // A newer message that is already being read (or was) is not waited for.
    const third = await receive({ spaceName: space, body: 'thanks' });
    await processMessage(deps(), ctx.orgId, third.id);
    expect(await holdForNewer(db, ctx.orgId, second.id, silent)).toEqual({
      held: 0,
      mergedInto: null,
    });
  });

  it('does not answer the same message twice', async () => {
    const space = `spaces/repeat-${run}`;
    const first = await receive({
      spaceName: space,
      body: 'Nova, can you check the login page on PF-44?',
    });
    await processMessage(deps(), ctx.orgId, first.id);

    llm.clear();
    const again = await receive({
      spaceName: space,
      body: 'can you check the login page on PF-44',
    });
    const result = await processMessage(deps(), ctx.orgId, again.id);
    expect(result.decision.action).toBe('remember');
    expect(result.decision.reasons[0]).toContain('answered already');
    expect(llm.requests).toHaveLength(0);
    expect(await replies(again.id)).toEqual([]);

    // A short answer twice is not a repeat ("yes" to two questions).
    const yes1 = await receive({ spaceName: `spaces/yes-${run}`, body: 'yes' });
    await processMessage(deps(), ctx.orgId, yes1.id);
    const yes2 = await receive({ spaceName: `spaces/yes-${run}`, body: 'yes' });
    expect((await processMessage(deps(), ctx.orgId, yes2.id)).decision.action).toBe('reply');
  });

  it('keeps an email it is only copied on, without a reply', async () => {
    llm.clear();
    const m = await receive({
      source: 'gmail',
      spaceType: 'email',
      spaceName: null,
      threadKey: `thread-cc-${run}`,
      subject: 'Release notes',
      body: 'Team, the release is on Friday.',
      to: [`dev@${domain}`],
      cc: [`nova@${domain}`],
    });
    const result = await processMessage(deps(), ctx.orgId, m.id);
    expect(result.decision.action).toBe('remember');
    expect(result.decision.reasons[0]).toContain('Cc');
    expect(llm.requests).toHaveLength(0);
  });

  it('tells the model what it is already working on, so it is not started again', async () => {
    const asked = await receive({ spaceName: `spaces/work-${run}`, body: 'Nova, pick PF-7994' });
    await inOrg((trx) =>
      trx
        .insertInto('conversations.code_sessions')
        .values({
          org_id: ctx.orgId,
          employee_id: nova.id,
          message_id: asked.id,
          kind: 'change',
          host: 'github',
          repo: 'acme/web',
          commit_sha: null,
          agent: 'codex',
          model: null,
          answer: null,
          confident: null,
          input_tokens: null,
          output_tokens: null,
          duration_ms: null,
          error: null,
          status: 'running',
          issue_key: 'PF-7994',
          created_at: new Date('2026-12-21T13:26:00Z'),
          updated_at: new Date(),
        })
        .execute(),
    );
    const lines = await inOrg((trx) => currentWork(trx, nova.id));
    expect(lines).toEqual([
      'PF-7994 in acme/web (the ticket): working on it now; asked by Mia, since 2026-12-21 13:26 UTC',
    ]);

    llm.clear();
    const again = await receive({
      spaceType: 'email',
      source: 'gmail',
      spaceName: null,
      threadKey: `mail-${run}`,
      to: [`nova@${domain}`],
      subject: 'PF-7994',
      body: 'Can you do PF-7994?',
    });
    await processMessage(deps(), ctx.orgId, again.id);
    expect(llm.prompts('chat_reply')[0]).toContain(
      'What you are working on now:\n- PF-7994 in acme/web',
    );
  });

  it('gives the model the last 40 messages of the conversation', async () => {
    const space = `spaces/long-${run}`;
    for (let i = 1; i <= 45; i++) {
      const m = await receive({
        spaceName: space,
        body: `note number ${i}`,
        senderEmail: `mia@${domain}`,
      });
      await inOrg((trx) =>
        trx
          .updateTable('conversations.inbound_messages')
          .set({ status: 'decided' })
          .where('id', '=', m.id)
          .execute(),
      );
    }
    llm.clear();
    const last = await receive({ spaceName: space, body: 'Nova, sum those up?' });
    await processMessage(deps(), ctx.orgId, last.id);
    const [prompt] = llm.prompts('classification');
    expect(prompt).toContain('the last 40 messages here');
    expect(prompt).toContain('Mia: note number 45');
    expect(prompt).toContain('Mia: note number 6\n');
    expect(prompt).not.toContain('Mia: note number 5\n');
    expect(mia.id).toBeTruthy();
  });
});
