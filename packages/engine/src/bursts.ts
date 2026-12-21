import { withTenant, type Database, type InboundMessage, type Kysely, type Tx } from '@aiw/db';
import type { Logger } from '@aiw/logger';

/**
 * People write in bursts: "Nova, can you check PF-7994" · "the login page" · "on staging",
 * seconds apart. Each message waits for the person to stop typing; then the last one is
 * read with the ones before it and answered once. Earlier ones are merged into it
 * (inbound_messages.merged_into), never lost.
 */

/** How long a message waits for the next one from the same person, by channel. */
const QUIET_MS: Record<string, number> = {
  google_chat: 10_000,
  // Email is slower: "sorry, forgot the attachment" comes a minute later.
  gmail: 120_000,
};

export function quietMs(source: string): number {
  return QUIET_MS[source] ?? 0;
}

/** Most messages read together as one. */
const MAX_BURST = 20;

type Row = Pick<
  InboundMessage,
  | 'id'
  | 'org_id'
  | 'employee_id'
  | 'source'
  | 'conversation_key'
  | 'sender_member_id'
  | 'sender_email'
  | 'received_at'
  | 'status'
>;

function load(trx: Tx, messageId: string): Promise<Row | undefined> {
  return trx
    .selectFrom('conversations.inbound_messages')
    .select([
      'id',
      'org_id',
      'employee_id',
      'source',
      'conversation_key',
      'sender_member_id',
      'sender_email',
      'received_at',
      'status',
    ])
    .where('id', '=', messageId)
    .executeTakeFirst();
}

/** A later message from the same person in the same conversation, not yet being read. */
function newerFromSender(trx: Tx, m: Row) {
  let q = trx
    .selectFrom('conversations.inbound_messages')
    .select(['id'])
    .where('employee_id', '=', m.employee_id)
    .where('conversation_key', '=', m.conversation_key)
    .where('id', '>', m.id)
    .where('status', '=', 'received')
    .where('merged_into', 'is', null);
  q = m.sender_member_id
    ? q.where('sender_member_id', '=', m.sender_member_id)
    : q.where('sender_email', '=', m.sender_email ?? '');
  return q.orderBy('id', 'desc').limit(1).forUpdate();
}

/** Point this message, and everything already merged into it, at the newer one. */
async function mergeInto(trx: Tx, messageId: string, newerId: string): Promise<void> {
  await trx
    .updateTable('conversations.inbound_messages')
    .set({ merged_into: newerId })
    .where((eb) => eb.or([eb('id', '=', messageId), eb('merged_into', '=', messageId)]))
    .execute();
}

/** How much longer this message waits for the person to stop typing (0: go on now). */
export async function settleWait(
  db: Kysely<Database>,
  orgId: string,
  messageId: string,
  now: Date = new Date(),
): Promise<number> {
  const m = await withTenant(db, orgId, (trx) => load(trx, messageId));
  if (!m || m.status !== 'received') return 0;
  const quiet = quietMs(m.source);
  if (quiet === 0) return 0;
  const left = new Date(m.received_at).getTime() + quiet - now.getTime();
  return Math.max(0, Math.min(left, quiet));
}

/**
 * After the wait: when the same person wrote again in this conversation, this message is
 * read with that one instead of on its own. Recorded as decided, with the reason, so the
 * inbox shows it and the sweep leaves it alone.
 */
export async function standDownForNewer(
  db: Kysely<Database>,
  orgId: string,
  messageId: string,
  logger: Logger,
): Promise<{ mergedInto: string | null }> {
  return withTenant(db, orgId, async (trx) => {
    const m = await trx
      .selectFrom('conversations.inbound_messages')
      .select([
        'id',
        'org_id',
        'employee_id',
        'source',
        'conversation_key',
        'sender_member_id',
        'sender_email',
        'received_at',
        'status',
      ])
      .where('id', '=', messageId)
      .forUpdate()
      .executeTakeFirst();
    if (!m || m.status !== 'received') return { mergedInto: null };
    const newer = await newerFromSender(trx, m).executeTakeFirst();
    if (!newer) return { mergedInto: null };
    await mergeInto(trx, m.id, newer.id);
    await trx
      .updateTable('conversations.inbound_messages')
      .set({ status: 'decided', last_error: null })
      .where('id', '=', m.id)
      .execute();
    await trx
      .insertInto('conversations.message_decisions')
      .values({
        org_id: orgId,
        message_id: m.id,
        facts: JSON.stringify({}),
        classification: null,
        action: 'ignore',
        reasons: [
          'They wrote again within seconds: read together with their next message, and answered once there',
        ],
        needs: [],
        model: null,
        prompt_version: null,
        latency_ms: null,
        input_tokens: null,
        output_tokens: null,
        error_code: null,
      })
      .execute();
    logger.info(
      { message_id: m.id, merged_into: newer.id },
      'they wrote again: read together with the next message',
    );
    return { mergedInto: newer.id };
  });
}

/**
 * Before sending: when the same person wrote again while the reply was written, and that
 * message has not been read yet, the reply is held and this message is read with the new
 * one, so they get one reply that covers both. Ticket changes already made stay made; the
 * newer message is told about them (alreadyDoneFor).
 */
export async function holdForNewer(
  db: Kysely<Database>,
  orgId: string,
  messageId: string,
  logger: Logger,
): Promise<{ held: number; mergedInto: string | null }> {
  return withTenant(db, orgId, async (trx) => {
    const m = await load(trx, messageId);
    if (!m) return { held: 0, mergedInto: null };
    const newer = await newerFromSender(trx, m).executeTakeFirst();
    if (!newer) return { held: 0, mergedInto: null };
    const held = await trx
      .updateTable('conversations.outbound_messages')
      .set({ status: 'held' })
      .where('in_reply_to', '=', m.id)
      .where('status', '=', 'queued')
      .where('kind', 'in', ['reply', 'ask'])
      .returning('id')
      .execute();
    if (held.length === 0) return { held: 0, mergedInto: null };
    await mergeInto(trx, m.id, newer.id);
    logger.info(
      { message_id: m.id, merged_into: newer.id, held: held.length },
      'they wrote again while the reply was written: holding it, one reply will cover both',
    );
    return { held: held.length, mergedInto: newer.id };
  });
}

/** The messages read with this one, oldest first. */
export function burstOf(
  trx: Tx,
  messageId: string,
): Promise<Pick<InboundMessage, 'id' | 'body' | 'subject' | 'mentions' | 'status'>[]> {
  return trx
    .selectFrom('conversations.inbound_messages')
    .select(['id', 'body', 'subject', 'mentions', 'status'])
    .where('merged_into', '=', messageId)
    .orderBy('id')
    .limit(MAX_BURST)
    .execute();
}

/** One message made of a burst: the texts in order, every mention. */
export function readTogether<T extends Pick<InboundMessage, 'body' | 'mentions' | 'subject'>>(
  message: T,
  burst: Pick<InboundMessage, 'body' | 'mentions' | 'subject'>[],
): T {
  if (burst.length === 0) return message;
  return {
    ...message,
    subject: message.subject ?? burst.find((b) => b.subject)?.subject ?? null,
    body: [...burst.map((b) => b.body), message.body].join('\n'),
    mentions: [...new Set([...burst.flatMap((b) => b.mentions), ...message.mentions])],
  };
}

const ACTION_WORDS: Record<string, string> = {
  comment: 'commented on',
  transition: 'moved',
  assign_to_me: 'assigned to yourself',
  work: 'queued the work on',
};

/** Ticket changes already made for these messages, in words. */
export async function alreadyDoneFor(trx: Tx, messageIds: string[]): Promise<string[]> {
  if (messageIds.length === 0) return [];
  const rows = await trx
    .selectFrom('conversations.ticket_actions')
    .select(['issue_key', 'kind', 'request'])
    .where('message_id', 'in', messageIds)
    .where('status', '=', 'done')
    .orderBy('created_at')
    .execute();
  return rows.map((r) => {
    const to = typeof r.request.to === 'string' ? ` to ${r.request.to}` : '';
    return `${ACTION_WORDS[r.kind] ?? r.kind} ${r.issue_key}${r.kind === 'transition' ? to : ''}`;
  });
}

/** Lowercase words only, without the employee's own name. */
export function normalized(text: string, employeeName: string): string {
  const name = new Set(employeeName.toLowerCase().split(/\s+/).filter(Boolean));
  return text
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\s-]/gu, ' ')
    .split(/\s+/)
    .filter((w) => w && !name.has(w))
    .join(' ');
}

/** Shorter texts ("ok", "yes") are often meant twice. */
const MIN_REPEAT_CHARS = 20;
const REPEAT_WINDOW_MS = 10 * 60 * 1000;

/**
 * The same person sent the same text in this conversation in the last 10 minutes, and it
 * was answered: a repeat, not a new ask. Returns when the first one came.
 */
export async function repeatOf(
  trx: Tx,
  message: Pick<
    InboundMessage,
    | 'id'
    | 'employee_id'
    | 'conversation_key'
    | 'sender_member_id'
    | 'sender_email'
    | 'body'
    | 'received_at'
  >,
  employeeName: string,
): Promise<{ id: string; at: Date } | null> {
  const text = normalized(message.body, employeeName);
  if (text.length < MIN_REPEAT_CHARS) return null;
  const since = new Date(new Date(message.received_at).getTime() - REPEAT_WINDOW_MS);
  let q = trx
    .selectFrom('conversations.inbound_messages as m')
    .innerJoin('conversations.message_decisions as d', 'd.message_id', 'm.id')
    .select(['m.id', 'm.body', 'm.received_at'])
    .where('m.employee_id', '=', message.employee_id)
    .where('m.conversation_key', '=', message.conversation_key)
    .where('m.id', '<', message.id)
    .where('m.received_at', '>=', since)
    .where('m.merged_into', 'is', null)
    .where('d.action', 'in', ['reply', 'acknowledge'])
    .where((eb) =>
      eb.exists(
        eb
          .selectFrom('conversations.outbound_messages as o')
          .select('o.id')
          .whereRef('o.in_reply_to', '=', 'm.id')
          .where('o.kind', '=', 'reply')
          .where('o.status', 'in', ['draft', 'queued', 'sent']),
      ),
    );
  q = message.sender_member_id
    ? q.where('m.sender_member_id', '=', message.sender_member_id)
    : q.where('m.sender_email', '=', message.sender_email ?? '');
  const earlier = await q.orderBy('m.id', 'desc').limit(10).execute();
  const same = earlier.find((e) => normalized(e.body, employeeName) === text);
  return same ? { id: same.id, at: new Date(same.received_at) } : null;
}
