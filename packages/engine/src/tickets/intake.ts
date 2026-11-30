import { withTenant, type Database, type Kysely, type Tx } from '@aiw/db';
import type { Logger } from '@aiw/logger';
import { nameAppears } from '../facts';
import { rememberAccount } from '../mentions';
import { recordInbound } from '../messages';
import type { FeedComment, TicketWriter } from './types';

/**
 * Ticket comments as an intake, for any tracker. Comments that address an AI employee (by
 * name, or an @mention of its name) arrive as messages, like Chat and email, with the
 * tracker's id as their source, and are answered with a comment. Comments are read by
 * polling recently updated tickets, which works without a public URL; a cursor per
 * organization and tracker keeps each comment from being read twice, and storing is
 * idempotent anyway. The employee's own comments carry a hidden tag and are never read.
 */

const MAX_TICKETS = 50;
const COMMENTS_PER_TICKET = 20;
/** Read a little further back than the last poll, for clocks and slow indexing. */
const OVERLAP_MS = 2 * 60_000;
/** On the very first poll, read nothing older than this. */
const FIRST_LOOK_BACK_MS = 10 * 60_000;

export interface TicketIntakeDeps {
  db: Kysely<Database>;
  tracker: TicketWriter;
  logger: Logger;
}

interface AiEmployee {
  id: string;
  display_name: string;
  email: string | null;
}

/** "Himakshi Mall(Technology-New Delhi)" → "himakshi mall" */
const plainName = (n: string) =>
  n
    .replace(/\(.*?\)/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .toLowerCase();

/** Whether the comment was written by an employee (tagged, or signed by one). */
export function isOwnComment(c: FeedComment): boolean {
  if (c.tag) return true;
  return /\(AI employee\)(, asked by .+)?\s*$/i.test(c.text.trim());
}

/** Which AI employees a comment addresses: an @mention of their name, or their name. */
export function addressedEmployees(text: string, employees: AiEmployee[]): AiEmployee[] {
  return employees.filter((e) => nameAppears(e.display_name, text));
}

async function orgMembers(trx: Tx) {
  return trx
    .selectFrom('workforce.members')
    .select(['id', 'type', 'display_name', 'email', 'status'])
    .where('status', 'not in', ['terminated', 'removed'])
    .execute();
}

/**
 * One poll: tickets updated since the last one, their new comments, and a stored message
 * for each comment that addresses an AI employee. Returns the messages to process.
 */
export async function pollTicketComments(
  deps: TicketIntakeDeps,
  orgId: string,
  now = new Date(),
  /** Only these AI employees read comments (those with it switched on). Default: all. */
  employeeIds?: string[],
): Promise<{ messageIds: string[]; tickets: number; comments: number }> {
  const { tracker } = deps;
  const log = deps.logger.child({
    org_id: orgId,
    component: 'ticket-intake',
    tracker: tracker.provider,
  });
  const cursor = await withTenant(deps.db, orgId, (trx) =>
    trx
      .selectFrom('conversations.ticket_cursors')
      .selectAll()
      .where('org_id', '=', orgId)
      .where('provider', '=', tracker.provider)
      .executeTakeFirst(),
  );
  const since = cursor
    ? new Date(cursor.last_comment_at)
    : new Date(now.getTime() - FIRST_LOOK_BACK_MS);
  const lastPoll = cursor?.last_polled_at ? new Date(cursor.last_polled_at) : since;
  const minutes =
    (now.getTime() - Math.min(lastPoll.getTime(), since.getTime()) + OVERLAP_MS) / 60_000;

  const members = await withTenant(deps.db, orgId, orgMembers);
  const employees = members
    .filter((m) => m.type === 'ai' && m.status !== 'suspended')
    .filter((m) => !employeeIds || employeeIds.includes(m.id))
    .map((m) => ({ id: m.id, display_name: m.display_name, email: m.email }));

  let newest = since;
  const ids: string[] = [];
  let read = 0;
  const tickets = employees.length > 0 ? await tracker.recentlyUpdated(minutes, MAX_TICKETS) : [];
  for (const ticket of tickets) {
    // Only allowed projects (the tracker filters too).
    if (!tracker.allows(ticket.key)) continue;
    const comments = await tracker.listComments(ticket.key, COMMENTS_PER_TICKET);
    for (const c of comments.reverse()) {
      const created = new Date(c.created);
      if (Number.isNaN(created.getTime()) || created <= since) continue;
      if (created > newest) newest = created;
      read++;
      if (!c.text || isOwnComment(c)) continue;
      for (const employee of addressedEmployees(c.text, employees)) {
        const id = await ingestComment(deps, orgId, { ticket, comment: c, employee, members }, log);
        if (id) ids.push(id);
      }
    }
  }
  await saveCursor(deps.db, orgId, tracker, { last_comment_at: newest, last_polled_at: now });
  if (read > 0 || ids.length > 0) {
    log.info(
      { tickets: tickets.length, comments: read, stored: ids.length },
      'ticket comments read',
    );
  }
  return { messageIds: ids, tickets: tickets.length, comments: read };
}

async function saveCursor(
  db: Kysely<Database>,
  orgId: string,
  tracker: { provider: string; site: string },
  at: { last_comment_at: Date; last_polled_at: Date | null; last_error?: string },
): Promise<void> {
  const now = new Date();
  await withTenant(db, orgId, (trx) =>
    trx
      .insertInto('conversations.ticket_cursors')
      .values({
        org_id: orgId,
        provider: tracker.provider,
        site: tracker.site,
        last_comment_at: at.last_comment_at,
        last_polled_at: at.last_polled_at,
        last_error: at.last_error ?? null,
        updated_at: now,
      })
      .onConflict((oc) =>
        oc.columns(['org_id', 'provider']).doUpdateSet(
          at.last_error
            ? { last_error: at.last_error, updated_at: now }
            : {
                site: tracker.site,
                last_comment_at: at.last_comment_at,
                last_polled_at: at.last_polled_at,
                last_error: null,
                updated_at: now,
              },
        ),
      )
      .execute(),
  );
}

/** Record a failed poll on the cursor, for the dashboard. */
export async function noteTicketPollError(
  db: Kysely<Database>,
  orgId: string,
  tracker: { provider: string; site: string },
  message: string,
): Promise<void> {
  // No cursor yet: start from now, so a failing first poll does not read history later.
  await saveCursor(db, orgId, tracker, {
    last_comment_at: new Date(),
    last_polled_at: null,
    last_error: message.slice(0, 2000),
  });
}

async function ingestComment(
  deps: TicketIntakeDeps,
  orgId: string,
  input: {
    ticket: { key: string; summary: string };
    comment: FeedComment;
    employee: AiEmployee;
    members: Awaited<ReturnType<typeof orgMembers>>;
  },
  log: Logger,
): Promise<string | null> {
  const { ticket, comment, employee } = input;
  const { provider } = deps.tracker;
  const author = comment.author;
  // Trackers often hide emails: match the person by email, else by name.
  const person =
    (author?.email && input.members.find((m) => m.email?.toLowerCase() === author.email)) ||
    (author &&
      input.members.find(
        (m) => m.type === 'human' && plainName(m.display_name) === plainName(author.name),
      ));
  const email = person ? person.email : (author?.email ?? null);
  const mentioned = new RegExp(
    `@${employee.display_name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\b`,
    'i',
  ).test(comment.text);
  const recorded = await withTenant(deps.db, orgId, async (trx) => {
    // Their account on the tracker, so replies elsewhere can mention them too.
    if (author && email) {
      await rememberAccount(trx, { orgId, provider, handle: author.id, email, name: author.name });
    }
    return recordInbound(trx, {
      orgId,
      employeeId: employee.id,
      source: provider,
      externalId: `${ticket.key}/comment/${comment.id}`,
      // The ticket is the conversation, and where the reply goes.
      threadKey: `${provider}:${ticket.key}`,
      replyThread: ticket.key,
      spaceName: `${provider}:${ticket.key}`,
      spaceDisplayName: `${ticket.key}: ${ticket.summary}`.slice(0, 200),
      spaceType: 'space',
      senderEmail: email,
      senderName: person?.display_name ?? author?.name ?? null,
      senderExternalId: author?.id ?? null,
      subject: `${ticket.key}: ${ticket.summary}`.slice(0, 1000),
      body: comment.text,
      // An @mention of its name counts as a mention, as in Chat.
      mentions: mentioned && employee.email ? [employee.email] : [],
      to: [],
      cc: [],
      sentAt: new Date(comment.created),
    });
  });
  log.info(
    {
      employee_id: employee.id,
      key: ticket.key,
      comment_id: comment.id,
      message_id: recorded.message.id,
      duplicate: recorded.duplicate,
      mentioned,
      sender_known: recorded.message.sender_member_id !== null,
    },
    recorded.duplicate ? 'ticket comment already stored' : 'ticket comment received',
  );
  if (recorded.duplicate && recorded.message.status === 'decided') return null;
  return recorded.message.id;
}
