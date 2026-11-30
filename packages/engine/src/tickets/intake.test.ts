import { Writable } from 'node:stream';
import { createDb, createMigrator, withTenant, type Member, type OutboundMessage } from '@aiw/db';
import { createLogger } from '@aiw/logger';
import type { ActorContext } from '@aiw/platform';
import { addPerson, hireEmployee, registerOrganization } from '@aiw/workforce';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { sendQueuedReplies } from '../channels/delivery';
import { addressedEmployees, isOwnComment, pollTicketComments } from './intake';
import { replyBody, ticketCommentSender } from './reply';
import type { FeedComment, RichText, TicketWriter } from './types';

const url = process.env.TEST_DATABASE_URL;
const silent = createLogger({
  service: 'test',
  destination: new Writable({ write: (_c, _e, cb) => cb() }),
});

/** A fake ticket tracker: tickets with comments; posting a comment adds it. */
class FakeTracker implements TicketWriter {
  readonly provider = 'jira';
  readonly name = 'Jira';
  readonly site = 'example.atlassian.net';
  comments = new Map<string, FeedComment[]>();
  posted: { key: string; body: RichText; tag: Record<string, unknown> | undefined }[] = [];
  allows = (key: string) => key.startsWith('PF-');
  keysIn = () => [];
  getTicket = async () => null;
  search = async () => [];
  async recentlyUpdated() {
    return [...this.comments.keys()].map((key) => ({ key, summary: `Summary of ${key}` }));
  }
  async listComments(key: string) {
    return [...(this.comments.get(key) ?? [])].reverse();
  }
  async comment(key: string, body: RichText, tag?: Record<string, unknown>) {
    const id = `c${this.posted.length + 100}`;
    this.posted.push({ key, body, tag });
    const text = body.paragraphs
      .map((p) =>
        p
          .map((i) => ('text' in i ? i.text : 'mention' in i ? `@${i.mention.name}` : '\n'))
          .join(''),
      )
      .join('\n');
    this.add(key, { id, created: new Date().toISOString(), author: null, text, tag: tag ?? null });
    return { id };
  }
  add(key: string, c: FeedComment) {
    this.comments.set(key, [...(this.comments.get(key) ?? []), c]);
  }
  async me() {
    return { id: 'acc-token', name: 'Token', email: null };
  }
  async findUser() {
    return null;
  }
  async transitions() {
    return [];
  }
  async transition() {}
  async assign() {}
}

describe('ticket comment intake rules', () => {
  const employees = [{ id: 'e1', display_name: 'Nova', email: 'nova@co.test' }];
  it('finds who a comment addresses, by name or @mention', () => {
    expect(addressedEmployees('@Nova can you check this?', employees)).toHaveLength(1);
    expect(addressedEmployees('Nova, thoughts?', employees)).toHaveLength(1);
    expect(addressedEmployees('Novak said hi', employees)).toEqual([]);
  });

  it('never reads its own comments: tagged, or signed by an AI employee', () => {
    const base = { id: '1', created: '', author: null };
    expect(isOwnComment({ ...base, text: 'x', tag: { kind: 'reply' } })).toBe(true);
    expect(isOwnComment({ ...base, text: 'Done.\nNova (AI employee)', tag: null })).toBe(true);
    expect(
      isOwnComment({
        ...base,
        text: 'Moved.\nNova (AI employee), asked by Mia in Google Chat',
        tag: null,
      }),
    ).toBe(true);
    expect(isOwnComment({ ...base, text: 'Nova please look', tag: null })).toBe(false);
  });

  it('turns @names into real mentions and signs the comment', () => {
    const doc = replyBody(
      '@Mia Wong it is in review.\nSee @Raj.\n\nThanks',
      [
        { name: 'Mia Wong', id: 'acc-mia' },
        { name: 'Raj', id: 'acc-raj' },
      ],
      'Nova (AI employee)',
    );
    expect(doc.paragraphs[0]).toEqual([
      { mention: { name: 'Mia Wong', id: 'acc-mia' } },
      { text: ' it is in review.' },
      { lineBreak: true },
      { text: 'See ' },
      { mention: { name: 'Raj', id: 'acc-raj' } },
      { text: '.' },
    ]);
    expect(doc.paragraphs[1]).toEqual([{ text: 'Thanks' }]);
    expect(doc.footer).toBe('Nova (AI employee)');
  });
});

describe.skipIf(!url)('ticket comment intake', () => {
  const db = createDb({ connectionString: url ?? 'postgres://unused', logger: silent });
  const run = Date.now().toString(36);
  const domain = `tintake-${run}.test`;
  const tracker = new FakeTracker();
  let admin: Member;
  let nova: Member;
  let mia: Member;
  let ctx: ActorContext;
  const now = new Date();
  const ago = (min: number) => new Date(now.getTime() - min * 60_000).toISOString();
  const author = (name: string, id: string) => ({ id, name, email: null });
  const deps = { db, tracker, logger: silent };

  beforeAll(async () => {
    const up = await createMigrator(db as never).migrateToLatest();
    if (up.error) throw up.error;
    const reg = await registerOrganization(db, {
      subject: `test:tintake-${run}`,
      email: `owner@${domain}`,
      displayName: 'Owner',
      orgName: 'Ticket Intake Co',
      domain,
      requestId: 'req-setup',
    });
    admin = reg.member;
    ctx = { orgId: reg.organization.id, actorMemberId: admin.id, requestId: 'req-test' };
    mia = await withTenant(db, ctx.orgId, (trx) =>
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
  });
  afterAll(() => db.destroy());

  it('stores new comments that address the employee, once, and skips the rest', async () => {
    const say = (
      key: string,
      id: string,
      min: number,
      who: ReturnType<typeof author>,
      text: string,
      tag: Record<string, unknown> | null = null,
    ) => tracker.add(key, { id, created: ago(min), author: who, text, tag });
    say('PF-1', '1', 30, author('Mia Wong', 'acc-mia'), '@Nova old question');
    say(
      'PF-1',
      '2',
      3,
      author('Mia Wong(Product-Delhi)', 'acc-mia'),
      '@Nova what is left on this ticket?',
    );
    say('PF-1', '3', 2, author('Raj', 'acc-raj'), 'Deployed to staging');
    say('PF-1', '4', 1, author('Tushar', 'acc-token'), 'Nova will look', { kind: 'reply' });
    say('QA-9', '5', 1, author('Raj', 'acc-raj'), 'Nova?');

    const first = await pollTicketComments(deps, ctx.orgId, now);
    expect(first.messageIds).toHaveLength(1);
    const stored = await withTenant(db, ctx.orgId, (trx) =>
      trx
        .selectFrom('conversations.inbound_messages')
        .selectAll()
        .where('id', '=', first.messageIds[0]!)
        .executeTakeFirstOrThrow(),
    );
    expect(stored).toMatchObject({
      source: 'jira',
      external_id: 'PF-1/comment/2',
      thread_key: 'jira:PF-1',
      reply_thread: 'PF-1',
      space_type: 'space',
      space_display_name: 'PF-1: Summary of PF-1',
      sender_member_id: mia.id,
      sender_name: 'Mia Wong',
      sender_external_id: 'acc-mia',
      body: '@Nova what is left on this ticket?',
      mentions: [`nova@${domain}`],
      conversation_key: 'thread:jira:PF-1',
    });
    // The commenter's tracker account is remembered for mentions elsewhere.
    const account = await withTenant(db, ctx.orgId, (trx) =>
      trx
        .selectFrom('conversations.people_accounts')
        .select(['provider', 'handle'])
        .where('email', '=', `mia@${domain}`)
        .executeTakeFirst(),
    );
    expect(account).toEqual({ provider: 'jira', handle: 'acc-mia' });

    // Read again: nothing new.
    const again = await pollTicketComments(deps, ctx.orgId, new Date(now.getTime() + 60_000));
    expect(again.messageIds).toEqual([]);
  });

  it('answers with a tagged comment that @mentions the sender, exactly once', async () => {
    const inbound = await withTenant(db, ctx.orgId, (trx) =>
      trx
        .selectFrom('conversations.inbound_messages')
        .select('id')
        .where('employee_id', '=', nova.id)
        .where('external_id', '=', 'PF-1/comment/2')
        .executeTakeFirstOrThrow(),
    );
    const reply: OutboundMessage = await withTenant(db, ctx.orgId, (trx) =>
      trx
        .insertInto('conversations.outbound_messages')
        .values({
          org_id: ctx.orgId,
          employee_id: nova.id,
          in_reply_to: inbound.id,
          kind: 'reply',
          body: '@Mia Wong only the QA sign-off is left.',
          status: 'queued',
          answered: 'yes',
          sources: '[]',
          model: null,
          latency_ms: null,
          input_tokens: null,
          output_tokens: null,
          error_code: null,
          mentions: JSON.stringify([
            { name: 'Mia Wong', email: `mia@${domain}`, handles: { jira: 'acc-mia' } },
          ]),
        })
        .returningAll()
        .executeTakeFirstOrThrow(),
    );
    const delivery = {
      db,
      senders: { jira: ticketCommentSender(tracker, silent) },
      logger: silent,
    };
    expect(await sendQueuedReplies(delivery, ctx.orgId, inbound.id)).toEqual({
      sent: 1,
      failed: 0,
    });
    const posted = tracker.posted.at(-1)!;
    expect(posted.key).toBe('PF-1');
    expect(posted.tag).toEqual({ employee_id: nova.id, outbound_id: reply.id, kind: 'reply' });
    expect(posted.body.paragraphs[0]![0]).toEqual({ mention: { id: 'acc-mia', name: 'Mia Wong' } });
    expect(posted.body.footer).toBe('Nova (AI employee)');

    // A retry after the post: it finds its own comment instead of posting again.
    await withTenant(db, ctx.orgId, (trx) =>
      trx
        .updateTable('conversations.outbound_messages')
        .set({ status: 'queued' })
        .where('id', '=', reply.id)
        .execute(),
    );
    const count = tracker.posted.length;
    expect(await sendQueuedReplies(delivery, ctx.orgId, inbound.id)).toEqual({
      sent: 1,
      failed: 0,
    });
    expect(tracker.posted).toHaveLength(count);

    // Its own reply is never read back as a message.
    const after = await pollTicketComments(deps, ctx.orgId, new Date(Date.now() + 120_000));
    expect(after.messageIds).toEqual([]);
  });
});
