/**
 * TicketWorkWorkflow: one per queued piece of ticket work, id `ticket-work-<sessionId>`, so
 * it never runs twice at once. Started by the MessageWorkflow that queued it. The work
 * takes minutes (install, the coding agent, checks, the pull request); then the update for
 * the conversation that asked is sent.
 */
import { ActivityFailure, ApplicationFailure, log, proxyActivities } from '@temporalio/workflow';
import type { Activities } from '../activities';

const { doTicketWork } = proxyActivities<Activities>({
  startToCloseTimeout: '75 minutes',
  heartbeatTimeout: '2 minutes',
  retry: {
    initialInterval: '30 seconds',
    maximumAttempts: 2,
    nonRetryableErrorTypes: ['WorkOff'],
  },
});

const { sendReplies } = proxyActivities<Activities>({
  startToCloseTimeout: '1 minute',
  retry: {
    initialInterval: '3 seconds',
    backoffCoefficient: 2,
    maximumInterval: '1 minute',
    maximumAttempts: 8,
  },
});

export interface TicketWorkInput {
  orgId: string;
  sessionId: string;
}

export const ticketWorkWorkflowId = (sessionId: string) => `ticket-work-${sessionId}`;

export async function ticketWorkWorkflow(
  input: TicketWorkInput,
): Promise<{ status: string; prUrl: string | null } | { failed: true; reason: string }> {
  try {
    const outcome = await doTicketWork(input);
    log.info('ticket work finished', { session_id: input.sessionId, ...outcome });
    if (outcome.notify) {
      const sent = await sendReplies({ orgId: input.orgId, messageId: outcome.messageId });
      log.info('ticket work update sent', { session_id: input.sessionId, ...sent });
    }
    return { status: outcome.status, prUrl: outcome.prUrl };
  } catch (err) {
    const cause = err instanceof ActivityFailure ? err.cause : err;
    const reason =
      cause instanceof ApplicationFailure
        ? `${cause.type ?? 'error'}: ${cause.message}`
        : String(cause);
    log.error('ticket work gave up', { session_id: input.sessionId, reason });
    return { failed: true, reason };
  }
}
