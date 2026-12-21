import { withTenant } from '@aiw/db';
import type { Logger } from '@aiw/logger';
import type { EvidenceFile, SavedEvidence } from '../google/drive';
import { recordChange } from '@aiw/platform';
import { commentBody } from '../tickets/actions';
import type { Ticket, TicketPerson, TicketWriter } from '../tickets/types';
import type { WorkDeps } from './work';

/** How ticket work (a change or a QA run) tells people and records what it did. */

/**
 * Tell the people: a comment on the ticket @mentioning the requester and the people on it,
 * and an update in the conversation that asked (unless that conversation is the ticket's
 * own comments, where the comment already is the update). Returns whether an update waits
 * to be sent.
 */
export async function tell(
  deps: Pick<WorkDeps, 'db' | 'logger'>,
  input: {
    orgId: string;
    session: {
      message_id: string;
      employee_id: string;
      source: string;
      reply_thread: string | null;
      sender_email: string | null;
      sender_name: string | null;
    };
    employee: { id: string; name: string };
    key: string;
    tracker: TicketWriter | null;
    ticket: Ticket | null;
    requester: string;
    /** People to @mention first (the developer a ticket goes back to, a product manager). */
    mention?: TicketPerson[];
    commentText: string;
    updateText: string;
    log: Logger;
  },
): Promise<boolean> {
  const { tracker, ticket } = input;
  if (tracker && ticket) {
    try {
      const mentions: TicketPerson[] = [...(input.mention ?? [])];
      if (input.session.sender_email) {
        const asker = await tracker.findUser(input.session.sender_email).catch(() => null);
        if (asker && !mentions.some((m) => m.id === asker.id)) {
          mentions.push({ id: asker.id, name: asker.name });
        }
      }
      for (const p of [ticket.reporter, ticket.assignee]) {
        if (p && !mentions.some((m) => m.id === p.id) && mentions.length < 4) mentions.push(p);
      }
      const me = await tracker.me().catch(() => null);
      const people = mentions.filter((m) => m.id !== me?.id);
      await tracker.comment(
        ticket.key,
        commentBody(
          people,
          input.commentText,
          `${input.employee.name} (AI employee), asked by ${input.requester}`,
        ),
        { employee_id: input.employee.id, kind: 'work' },
      );
    } catch (err) {
      input.log.warn({ err, key: input.key }, 'could not comment on the ticket');
    }
  }
  const onTicket = tracker && input.session.source === tracker.provider;
  if (onTicket) return false;
  try {
    await withTenant(deps.db, input.orgId, (trx) =>
      trx
        .insertInto('conversations.outbound_messages')
        .values({
          org_id: input.orgId,
          employee_id: input.employee.id,
          in_reply_to: input.session.message_id,
          kind: 'update',
          body: input.updateText.slice(0, 4000),
          status: input.session.source === 'simulated' ? 'draft' : 'queued',
          answered: null,
          sources: '[]',
          model: null,
          latency_ms: null,
          input_tokens: null,
          output_tokens: null,
          error_code: null,
        })
        .execute(),
    );
    return input.session.source !== 'simulated';
  } catch (err) {
    input.log.error({ err }, 'could not queue the update for the conversation');
    return false;
  }
}

export async function audit(
  deps: Pick<WorkDeps, 'db' | 'logger'>,
  orgId: string,
  employeeId: string,
  action: string,
  details: Record<string, unknown>,
) {
  await withTenant(deps.db, orgId, (trx) =>
    recordChange(
      trx,
      { orgId, actorMemberId: employeeId, requestId: null },
      { action, resourceType: 'member', resourceId: employeeId, details },
    ),
  ).catch((err: unknown) => deps.logger.error({ err, action }, 'could not audit ticket work'));
}

/** The run's folder name: when, and what kind of evidence. */
export function runFolderName(kind: string, at: Date = new Date()): string {
  return `${at.toISOString().slice(0, 16).replace('T', ' ')} UTC ${kind}`;
}

/**
 * Keep a run's evidence in the employee's own Google Drive and remember the folder on the
 * session. Never stops the work: without Drive access, or when Google fails, the evidence is
 * on the ticket only, and the log says why.
 */
export async function keepEvidence(
  deps: Pick<WorkDeps, 'db' | 'logger' | 'drive'>,
  input: {
    orgId: string;
    employeeId: string;
    sessionId: string;
    key: string;
    kind: string;
    files: EvidenceFile[];
    log: Logger;
  },
): Promise<SavedEvidence | null> {
  const { log } = input;
  if (!deps.drive) {
    log.info({ key: input.key }, 'no drive on this worker: evidence on the ticket only');
    return null;
  }
  let saved;
  try {
    saved = await deps.drive.save(
      { orgId: input.orgId, employeeId: input.employeeId },
      { ticket: input.key, run: runFolderName(input.kind), files: input.files },
    );
  } catch (err) {
    log.warn({ err, key: input.key }, 'could not keep the evidence in drive: ticket only');
    return null;
  }
  if ('skipped' in saved) {
    log.info({ key: input.key, reason: saved.skipped }, 'evidence not kept in drive');
    return null;
  }
  await withTenant(deps.db, input.orgId, (trx) =>
    trx
      .updateTable('conversations.code_sessions')
      .set({ evidence_url: saved.folderUrl })
      .where('id', '=', input.sessionId)
      .execute(),
  ).catch((err: unknown) => log.error({ err }, 'could not record the evidence folder'));
  await audit(deps, input.orgId, input.employeeId, 'code.evidence_kept', {
    session_id: input.sessionId,
    key: input.key,
    kind: input.kind,
    files: saved.files,
    shared: saved.shared,
    folder_id: saved.folderId,
  });
  return saved;
}

/** The line on the ticket that links the Drive folder (Jira wiki markup). */
export function evidenceLinkLine(saved: SavedEvidence, employee: string): string {
  return `*All evidence:* [Google Drive folder|${saved.folderUrl}]${
    saved.shared
      ? ''
      : ` (only ${employee} can open it: sharing inside the company is turned off in your Google Workspace)`
  }`;
}

/** Put a line just before the comment's signature (its last line), or at the end. */
export function beforeSignature(wiki: string, line: string): string {
  const lines = wiki.split('\n');
  const last = lines.at(-1) ?? '';
  if (/^_.*\(AI employee\)_$/.test(last)) {
    return [...lines.slice(0, -1), line, '', last].join('\n');
  }
  return `${wiki}\n\n${line}`;
}
