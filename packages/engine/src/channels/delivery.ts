import { withTenant, type Database, type Kysely, type OutboundMessage } from '@aiw/db';
import type { Logger } from '@aiw/logger';
import { CHAT_NOT_JOINED } from '@aiw/workforce';
import {
  giveUpOnQuestion,
  overdueQuestions,
  queueReminder,
  questionSent,
  questionsToRemind,
  questionTarget,
} from '../colleagues';
import { channelFor } from './registry';
import type { ChannelSender } from './types';

export interface DeliveryDeps {
  db: Kysely<Database>;
  /** A sender per channel (message source) that is set up: { google_chat, gmail, jira }. */
  senders: Record<string, ChannelSender>;
  logger: Logger;
}

const codeOf = (err: unknown): string => {
  const code = (err as { code?: unknown } | null)?.code;
  return typeof code === 'string' ? code : 'unknown';
};
const retryable = (err: unknown) => (err as { retryable?: unknown } | null)?.retryable === true;

/**
 * Send one queued reply on the channel its message came from. Safe to repeat (each sender
 * finds a reply it already delivered). Retryable failures throw; others mark the reply
 * failed. Test messages and replies already sent are left as they are.
 */
export async function sendReply(
  deps: DeliveryDeps,
  orgId: string,
  replyId: string,
): Promise<OutboundMessage> {
  const { reply, target } = await withTenant(deps.db, orgId, async (trx) => {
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
    // A question to a colleague goes to a direct chat with them, whatever the conversation was.
    const ask = reply.kind === 'ask' ? await questionTarget(trx, reply.id) : null;
    return {
      reply,
      target: {
        ...inbound,
        ...(ask
          ? {
              source: 'google_chat',
              space_name: ask.spaceName,
              space_type: 'direct' as const,
              reply_thread: null,
              sender_email: ask.email,
              sender_name: ask.name,
              subject: null,
              email_message_id: null,
              email_references: null,
            }
          : {}),
        orgId,
        employeeId: reply.employee_id,
        employeeName: employee.display_name,
      },
    };
  });
  const channel = channelFor(target.source);
  if (reply.status !== 'queued' || channel.test) return reply;
  const started = performance.now();
  try {
    const sender = deps.senders[target.source];
    if (!sender) {
      throw Object.assign(new Error(`${channel.name} is not set up for sending`), {
        code: 'not_configured',
      });
    }
    const out = await sender.deliver(reply, target);
    const sent = await withTenant(deps.db, orgId, (trx) =>
      trx
        .updateTable('conversations.outbound_messages')
        .set({ status: 'sent', sent_at: new Date(), external_id: out.externalId, error_code: null })
        .where('id', '=', reply.id)
        .returningAll()
        .executeTakeFirstOrThrow(),
    );
    if (target.source === 'google_chat') await noteChatJoined(deps, orgId, reply.employee_id, true);
    if (reply.kind === 'ask') {
      await withTenant(deps.db, orgId, (trx) => questionSent(trx, reply.id, out.externalId));
    }
    deps.logger.info(
      {
        reply_id: reply.id,
        kind: reply.kind,
        channel: target.source,
        external_id: out.externalId,
        already_sent: out.alreadySent,
        send_ms: Math.round(performance.now() - started),
      },
      `reply sent by ${channel.name}`,
    );
    return sent;
  } catch (err) {
    const code = codeOf(err);
    deps.logger.error(
      { err, reply_id: reply.id, channel: target.source, code },
      `sending reply by ${channel.name} failed`,
    );
    if (retryable(err)) throw err;
    // Chat refused the reply: most often a chat its account hasn't joined. Say what fixes it.
    if (target.source === 'google_chat' && code === 'forbidden' && reply.kind !== 'ask') {
      await noteChatJoined(deps, orgId, reply.employee_id, false);
    }
    const failed = await withTenant(deps.db, orgId, (trx) =>
      trx
        .updateTable('conversations.outbound_messages')
        .set({ status: 'failed', error_code: `${target.source}_${code}`.slice(0, 64) })
        .where('id', '=', reply.id)
        .returningAll()
        .executeTakeFirstOrThrow(),
    );
    if (reply.kind === 'ask') await askFailed(deps, orgId, reply.id, code);
    return failed;
  }
}

/**
 * Questions to colleagues still unanswered after the wait: the person waiting is told there is
 * no answer yet, and the question closes. Safe to run often; each question is closed once.
 */
export async function followUpOverdueQuestions(
  deps: DeliveryDeps,
  minutes?: number,
): Promise<number> {
  const overdue = await overdueQuestions(deps.db, minutes);
  let told = 0;
  for (const q of overdue) {
    try {
      const update = await giveUpOnQuestion(deps, q.org_id, q.question_id, { status: 'expired' });
      if (update) {
        await sendReply(deps, q.org_id, update.updateId);
        told++;
      }
    } catch (err) {
      deps.logger.error({ err, question_id: q.question_id }, 'could not follow up on a question');
    }
  }
  if (overdue.length > 0) deps.logger.info({ overdue: overdue.length, told }, 'question follow-up');
  return told;
}

/**
 * Remind colleagues who haven't answered halfway through the wait: one short nudge in the
 * same direct chat. Returns how many were sent.
 */
export async function remindColleagues(deps: DeliveryDeps, minutes?: number): Promise<number> {
  const due = await questionsToRemind(deps.db, minutes);
  let sent = 0;
  for (const q of due) {
    try {
      const queued = await queueReminder(deps, q.org_id, q.question_id);
      if (queued) {
        const out = await sendReply(deps, q.org_id, queued.reminderId);
        if (out.status === 'sent') sent++;
      }
    } catch (err) {
      deps.logger.error({ err, question_id: q.question_id }, 'could not remind a colleague');
    }
  }
  if (due.length > 0) deps.logger.info({ due: due.length, sent }, 'colleague reminders');
  return sent;
}

/**
 * A question that could not be sent: the person waiting is told, and the question closes.
 * Never throws: the failure is already recorded on the question's message.
 */
async function askFailed(deps: DeliveryDeps, orgId: string, askId: string, code: string) {
  try {
    const q = await withTenant(deps.db, orgId, (trx) => questionTarget(trx, askId));
    if (!q) return;
    // A reminder that didn't go out: the question itself was sent, so it stays open and the
    // person waiting is told when the wait is over.
    if (q.reminder) {
      deps.logger.warn({ reply_id: askId, question_id: q.questionId, code }, 'reminder not sent');
      return;
    }
    const why =
      code === 'forbidden'
        ? 'Google Chat refused it (the account may need linking again to start new chats)'
        : `Google Chat failed (${code})`;
    const told = await giveUpOnQuestion(deps, orgId, q.questionId, {
      status: 'failed',
      error: why,
    });
    if (told) await sendReply(deps, orgId, told.updateId);
  } catch (err) {
    deps.logger.error(
      { err, reply_id: askId },
      'could not tell the person waiting about the question',
    );
  }
}

/**
 * Keep the "chat not joined" note on the employee's chat subscription in step with what Chat
 * does: set when it refuses a reply, cleared when a reply goes through (other problems stay).
 * Never fails the delivery.
 */
async function noteChatJoined(
  deps: DeliveryDeps,
  orgId: string,
  employeeId: string,
  joined: boolean,
): Promise<void> {
  try {
    await withTenant(deps.db, orgId, (trx) => {
      let q = trx
        .updateTable('conversations.chat_subscriptions')
        .set({ last_error: joined ? null : CHAT_NOT_JOINED, updated_at: new Date() })
        .where('employee_id', '=', employeeId)
        .where('state', '<>', 'deleted');
      q = joined
        ? q.where('last_error', '=', CHAT_NOT_JOINED)
        : q.where((eb) =>
            eb.or([eb('last_error', 'is', null), eb('last_error', '=', CHAT_NOT_JOINED)]),
          );
      return q.execute();
    });
  } catch (err) {
    deps.logger.error({ err, employee_id: employeeId }, 'could not note the chat state');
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
