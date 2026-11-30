import { withTenant, type Database, type Kysely, type OutboundMessage } from '@aiw/db';
import type { Logger } from '@aiw/logger';
import { JiraError } from '../jira';
import { sendJiraReply, type JiraChannel } from '../jira-reply';
import { postChatReply } from './chat';
import { GoogleApiError } from './errors';
import { sendEmailReply } from './gmail';
import type { GoogleWorkspace } from './workspace';

class NotConfigured extends Error {}

export type DeliveryDeps = {
  db: Kysely<Database>;
  /** Chat and email; null when Google is not set up. */
  google?: GoogleWorkspace | null;
  /** Jira comments; null when Jira writing is off. */
  jira?: JiraChannel | null;
  logger: Logger;
};

const CHANNEL = { google_chat: 'chat', gmail: 'email', jira: 'jira' } as const;

/**
 * Send one queued reply where its message came from: Chat, email or a Jira comment. Safe to repeat (each
 * channel finds a reply it already sent). Retryable failures throw; others mark the reply
 * failed. Test messages and replies already sent are left as they are.
 */
export async function sendReply(
  deps: DeliveryDeps,
  orgId: string,
  replyId: string,
): Promise<OutboundMessage> {
  const { reply, inbound } = await withTenant(deps.db, orgId, async (trx) => {
    const reply = await trx
      .selectFrom('conversations.outbound_messages')
      .selectAll()
      .where('id', '=', replyId)
      .executeTakeFirstOrThrow();
    const inbound = await trx
      .selectFrom('conversations.inbound_messages')
      .select([
        'source',
        'space_name',
        'space_type',
        'reply_thread',
        'sender_email',
        'sender_name',
        'subject',
        'email_message_id',
        'email_references',
      ])
      .where('id', '=', reply.in_reply_to)
      .executeTakeFirstOrThrow();
    const employee = await trx
      .selectFrom('workforce.members')
      .select('display_name')
      .where('id', '=', reply.employee_id)
      .executeTakeFirstOrThrow();
    return { reply, inbound: { ...inbound, employeeName: employee.display_name } };
  });
  if (reply.status !== 'queued' || inbound.source === 'simulated') return reply;
  const channel = CHANNEL[inbound.source];
  const auth = { orgId, employeeId: reply.employee_id };
  const started = performance.now();
  try {
    let out: { externalId: string; alreadySent: boolean };
    if (inbound.source === 'jira') {
      if (!deps.jira) throw new NotConfigured('Jira writing is off (JIRA_ACTIONS_ENABLED)');
      out = await sendJiraReply({ jira: deps.jira, logger: deps.logger }, reply, {
        reply_thread: inbound.reply_thread,
        employeeName: inbound.employeeName,
        employeeId: reply.employee_id,
      });
    } else {
      if (!deps.google) throw new NotConfigured('Google is not set up');
      const google = { ...deps, google: deps.google };
      out =
        inbound.source === 'gmail'
          ? await sendEmailReply(google, auth, reply, inbound)
          : await postChatReply(google, auth, reply, inbound);
    }
    const sent = await withTenant(deps.db, orgId, (trx) =>
      trx
        .updateTable('conversations.outbound_messages')
        .set({ status: 'sent', sent_at: new Date(), external_id: out.externalId, error_code: null })
        .where('id', '=', reply.id)
        .returningAll()
        .executeTakeFirstOrThrow(),
    );
    deps.logger.info(
      {
        reply_id: reply.id,
        kind: reply.kind,
        channel,
        external_id: out.externalId,
        already_sent: out.alreadySent,
        send_ms: Math.round(performance.now() - started),
      },
      `reply sent by ${channel}`,
    );
    return sent;
  } catch (err) {
    const code =
      err instanceof GoogleApiError || err instanceof JiraError
        ? err.code
        : err instanceof NotConfigured
          ? 'not_configured'
          : 'unknown';
    deps.logger.error(
      { err, reply_id: reply.id, channel, code },
      `sending reply by ${channel} failed`,
    );
    if ((err instanceof GoogleApiError || err instanceof JiraError) && err.retryable) throw err;
    return withTenant(deps.db, orgId, (trx) =>
      trx
        .updateTable('conversations.outbound_messages')
        .set({ status: 'failed', error_code: `${channel}_${code}` })
        .where('id', '=', reply.id)
        .returningAll()
        .executeTakeFirstOrThrow(),
    );
  }
}

/** Send every queued reply for a message, oldest first. */
export async function sendQueuedReplies(
  deps: DeliveryDeps,
  orgId: string,
  messageId: string,
): Promise<{ sent: number; failed: number }> {
  const queued = await withTenant(deps.db, orgId, (trx) =>
    trx
      .selectFrom('conversations.outbound_messages')
      .select('id')
      .where('in_reply_to', '=', messageId)
      .where('status', '=', 'queued')
      .orderBy('id')
      .execute(),
  );
  let sent = 0;
  let failed = 0;
  for (const q of queued) {
    const r = await sendReply(deps, orgId, q.id);
    if (r.status === 'sent') sent++;
    else if (r.status === 'failed') failed++;
  }
  return { sent, failed };
}
