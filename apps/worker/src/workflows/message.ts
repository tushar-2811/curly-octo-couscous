/**
 * MessageWorkflow: one per received message, id `message-<messageId>`, so a message is
 * never processed twice at once. Retries temporary model and database failures with
 * backoff; after the last attempt the message stays "needs review" and the sweep may
 * start it again later (apps/worker/src/sweep.ts).
 */
import {
  ActivityFailure,
  ApplicationFailure,
  log,
  ParentClosePolicy,
  patched,
  proxyActivities,
  sleep,
  startChild,
} from '@temporalio/workflow';
import { WorkflowExecutionAlreadyStartedError } from '@temporalio/common';
import { ticketWorkWorkflow, ticketWorkWorkflowId } from './work';
import type { Activities, MessageOutcome } from '../activities';

const { sendReplies } = proxyActivities<Activities>({
  startToCloseTimeout: '1 minute',
  retry: {
    initialInterval: '3 seconds',
    backoffCoefficient: 2,
    maximumInterval: '1 minute',
    maximumAttempts: 8,
  },
});

const { messageQuietWait, standDownForNewerMessage, holdRepliesForNewerMessage } =
  proxyActivities<Activities>({
    startToCloseTimeout: '30 seconds',
    retry: {
      initialInterval: '2 seconds',
      backoffCoefficient: 2,
      maximumInterval: '30 seconds',
      maximumAttempts: 6,
    },
  });

const { processInboundMessage } = proxyActivities<Activities>({
  // Classification, embeddings, lookups (a code question can take a few minutes) and a
  // reply draft, each with its own timeout.
  startToCloseTimeout: '10 minutes',
  retry: {
    initialInterval: '5 seconds',
    backoffCoefficient: 2,
    maximumInterval: '2 minutes',
    maximumAttempts: 6,
    nonRetryableErrorTypes: ['Engine:not_found', 'Engine:not_ai_employee'],
  },
});

export interface MessageInput {
  orgId: string;
  messageId: string;
}

export type MessageResult = MessageOutcome | { failed: true; reason: string };

export const messageWorkflowId = (messageId: string) => `message-${messageId}`;

export async function messageWorkflow(input: MessageInput): Promise<MessageResult> {
  try {
    // People write in bursts: wait until the sender stops typing (10 s in Chat, 2 minutes
    // for email). When they wrote again meanwhile, their newer message answers for both.
    const bursts = patched('message-bursts');
    if (bursts) {
      const wait = await messageQuietWait(input);
      if (wait > 0) await sleep(wait);
      const stood = await standDownForNewerMessage(input);
      if (stood.mergedInto) {
        log.info('read together with a newer message', {
          message_id: input.messageId,
          merged_into: stood.mergedInto,
        });
        return {
          action: 'ignore',
          status: 'decided',
          replies: 0,
          alreadyDecided: false,
          workIds: [],
          mergedInto: stood.mergedInto,
        };
      }
    }
    const outcome = await processInboundMessage(input);
    log.info('message processed', { message_id: input.messageId, ...outcome });
    // They wrote again while the reply was written: one reply, from the newer message.
    const held =
      bursts && outcome.replies > 0 && !outcome.alreadyDecided
        ? await holdRepliesForNewerMessage(input)
        : { held: 0, mergedInto: null };
    if (held.held > 0) {
      log.info('reply held for a newer message', {
        message_id: input.messageId,
        merged_into: held.mergedInto,
        held: held.held,
      });
    } else if (outcome.replies > 0) {
      const sent = await sendReplies(input);
      log.info('replies sent', { message_id: input.messageId, ...sent });
    }
    // Ticket work it queued runs on its own: this conversation is answered already.
    for (const sessionId of outcome.workIds ?? []) {
      try {
        await startChild(ticketWorkWorkflow, {
          workflowId: ticketWorkWorkflowId(sessionId),
          args: [{ orgId: input.orgId, sessionId }],
          parentClosePolicy: ParentClosePolicy.ABANDON,
        });
        log.info('ticket work started', { message_id: input.messageId, session_id: sessionId });
      } catch (err) {
        if (!(err instanceof WorkflowExecutionAlreadyStartedError)) throw err;
      }
    }
    return outcome;
  } catch (err) {
    const cause = err instanceof ActivityFailure ? err.cause : err;
    const reason =
      cause instanceof ApplicationFailure
        ? `${cause.type ?? 'error'}: ${cause.message}`
        : String(cause);
    log.error('message processing gave up', { message_id: input.messageId, reason });
    return { failed: true, reason };
  }
}
