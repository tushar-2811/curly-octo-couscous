import { withTenant, type Database, type Kysely, type Tx } from '@aiw/db';
import type { Logger } from '@aiw/logger';
import { adfToText, OWN_COMMENT_PROPERTY, type JiraFeed, type JiraRawComment } from './jira';
import { nameAppears } from './facts';
import { recordInbound } from './messages';

/**
 * Jira as an intake (Phase 2). Ticket comments that address an AI employee (by name, or
 * an @mention of its name) arrive as messages, like Chat and email, and are answered with
 * a Jira comment. Comments are read by polling recently updated tickets, which works
 * without a public URL; a cursor per organization keeps each comment from being read twice,
 * and storing is idempotent anyway. The employee's own comments carry a hidden property
 * and are never read as messages.
 */

const MAX_TICKETS = 50;
const COMMENTS_PER_TICKET = 20;
/** Read a little further back than the last poll, for clocks and slow indexing. */
const OVERLAP_MS = 2 * 60_000;
/** On the very first poll, read nothing older than this. */
const FIRST_LOOK_BACK_MS = 10 * 60_000;

export interface JiraIntakeDeps {
  db: Kysely<Database>;
  feed: JiraFeed;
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
export function isOwnComment(c: JiraRawComment, text: string): boolean {
  if (c.properties[OWN_COMMENT_PROPERTY] !== undefined) return true;
  return /\(AI employee\)(, asked by .+)?\s*$/i.test(text.trim());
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
export async function pollJiraComments(
  deps: JiraIntakeDeps,
  orgId: string,
  now = new Date(),
): Promise<{ messageIds: string[]; tickets: number; comments: number }> {
  const log = deps.logger.child({ org_id: orgId, component: 'jira-intake' });
  const cursor = await withTenant(deps.db, orgId, (trx) =>
    trx
      .selectFrom('conversations.jira_cursors')
      .selectAll()
      .where('org_id', '=', orgId)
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
    .map((m) => ({ id: m.id, display_name: m.display_name, email: m.email }));

  let newest = since;
  const ids: string[] = [];
  let read = 0;
  const tickets = employees.length > 0 ? await deps.feed.recentlyUpdated(minutes, MAX_TICKETS) : [];
  for (const ticket of tickets) {
    // Only allowed projects (the feed filters too).
    if (!deps.feed.allows(ticket.key)) continue;
    const comments = await deps.feed.listComments(ticket.key, COMMENTS_PER_TICKET);
    for (const c of comments.reverse()) {
      const created = new Date(c.created);
      if (Number.isNaN(created.getTime()) || created <= since) continue;
      if (created > newest) newest = created;
      read++;
      const text = adfToText(c.body).trim();
      if (!text || isOwnComment(c, text)) continue;
      for (const employee of addressedEmployees(text, employees)) {
        const id = await ingestComment(
          deps,
          orgId,
          { ticket, comment: c, text, employee, members },
          log,
        );
        if (id) ids.push(id);
      }
    }
  }
  await withTenant(deps.db, orgId, (trx) =>
    trx
      .insertInto('conversations.jira_cursors')
      .values({
        org_id: orgId,
        site: deps.feed.site,
        last_comment_at: newest,
        last_polled_at: now,
        last_error: null,
        updated_at: now,
      })
      .onConflict((oc) =>
        oc.column('org_id').doUpdateSet({
          site: deps.feed.site,
          last_comment_at: newest,
          last_polled_at: now,
          last_error: null,
          updated_at: now,
        }),
      )
      .execute(),
  );
  if (read > 0 || ids.length > 0) {
    log.info({ tickets: tickets.length, comments: read, stored: ids.length }, 'jira comments read');
  }
  return { messageIds: ids, tickets: tickets.length, comments: read };
}

/** Record a failed poll on the cursor, for the dashboard. */
export async function noteJiraPollError(
  db: Kysely<Database>,
  orgId: string,
  site: string,
  message: string,
): Promise<void> {
  await withTenant(db, orgId, (trx) =>
    trx
      .insertInto('conversations.jira_cursors')
      .values({
        org_id: orgId,
        site,
        // No cursor yet: start from now, so a failing first poll does not read history later.
        last_comment_at: new Date(),
        last_polled_at: null,
        last_error: message.slice(0, 2000),
        updated_at: new Date(),
      })
      .onConflict((oc) =>
        oc
          .column('org_id')
          .doUpdateSet({ last_error: message.slice(0, 2000), updated_at: new Date() }),
      )
      .execute(),
  );
}

async function ingestComment(
  deps: JiraIntakeDeps,
  orgId: string,
  input: {
    ticket: { key: string; summary: string };
    comment: JiraRawComment;
    text: string;
    employee: AiEmployee;
    members: Awaited<ReturnType<typeof orgMembers>>;
  },
  log: Logger,
): Promise<string | null> {
  const { ticket, comment, text, employee } = input;
  const author = comment.author;
  // Jira often hides emails: match the person by email, else by name.
  const person =
    (author?.email && input.members.find((m) => m.email?.toLowerCase() === author.email)) ||
    (author &&
      input.members.find(
        (m) => m.type === 'human' && plainName(m.display_name) === plainName(author.displayName),
      ));
  const mentioned = new RegExp(
    `@${employee.display_name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\b`,
    'i',
  ).test(text);
  const recorded = await withTenant(deps.db, orgId, (trx) =>
    recordInbound(trx, {
      orgId,
      employeeId: employee.id,
      source: 'jira',
      externalId: `${ticket.key}/comment/${comment.id}`,
      // The ticket is the conversation, and where the reply goes.
      threadKey: `jira:${ticket.key}`,
      replyThread: ticket.key,
      spaceName: `jira:${ticket.key}`,
      spaceDisplayName: `${ticket.key}: ${ticket.summary}`.slice(0, 200),
      spaceType: 'space',
      senderEmail: person ? person.email : (author?.email ?? null),
      senderName: person?.display_name ?? author?.displayName ?? null,
      senderExternalId: author?.accountId ?? null,
      subject: `${ticket.key}: ${ticket.summary}`.slice(0, 1000),
      body: text,
      // An @mention of its name counts as a mention, as in Chat.
      mentions: mentioned && employee.email ? [employee.email] : [],
      to: [],
      cc: [],
      sentAt: new Date(comment.created),
    }),
  );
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
    recorded.duplicate ? 'jira comment already stored' : 'jira comment received',
  );
  if (recorded.duplicate && recorded.message.status === 'decided') return null;
  return recorded.message.id;
}
