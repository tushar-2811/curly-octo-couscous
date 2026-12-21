/**
 * TicketWorkWorkflow: one per queued piece of ticket work, id `ticket-work-<sessionId>`, so
 * it never runs twice at once. Started by the MessageWorkflow that queued it. The work
 * takes minutes (install, the coding agent, checks, the pull request); then the update for
 * the conversation that asked is sent.
 */
import {
  ActivityFailure,
  ApplicationFailure,
  ContinueAsNew,
  continueAsNew,
  log,
  ParentClosePolicy,
  patched,
  proxyActivities,
  sleep,
  startChild,
} from '@temporalio/workflow';
import { WorkflowExecutionAlreadyStartedError } from '@temporalio/common';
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

const { claimWorkSlot } = proxyActivities<Activities>({
  startToCloseTimeout: '30 seconds',
  retry: { initialInterval: '5 seconds', backoffCoefficient: 2, maximumAttempts: 5 },
});

/**
 * How often a session waiting for its turn asks again, and after how many tries the
 * workflow continues as new (it keeps waiting; this only keeps its history small).
 */
const SLOT_POLL = '1 minute';
const SLOT_MAX_WAITS = 24 * 60;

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
    // One task at a time per employee: wait for its turn. It never starts beside other
    // work; a stuck run stops holding the slot after 90 minutes (claimWorkSlot). Workflows
    // started before this check run without it.
    if (patched('work-slot')) {
      let waits = 0;
      while ((await claimWorkSlot(input)) === 'busy') {
        if (waits === 0)
          log.info('ticket work waiting for its turn', { session_id: input.sessionId });
        if (++waits >= SLOT_MAX_WAITS) {
          log.info('ticket work still waiting after a day; continuing as new', {
            session_id: input.sessionId,
          });
          await continueAsNew<typeof ticketWorkWorkflow>(input);
        }
        await sleep(SLOT_POLL);
      }
    }
    const outcome = await doTicketWork(input);
    log.info('ticket work finished', { session_id: input.sessionId, ...outcome });
    if (outcome.notify) {
      const sent = await sendReplies({ orgId: input.orgId, messageId: outcome.messageId });
      log.info('ticket work update sent', { session_id: input.sessionId, ...sent });
    }
    // Work it queued for someone: a developer's fix for its QA report, or QA's retest.
    if (patched('work-follow-ups')) {
      for (const sessionId of outcome.followUps ?? []) {
        try {
          await startChild(ticketWorkWorkflow, {
            workflowId: ticketWorkWorkflowId(sessionId),
            args: [{ orgId: input.orgId, sessionId }],
            parentClosePolicy: ParentClosePolicy.ABANDON,
          });
          log.info('follow-up work started', { session_id: input.sessionId, follow_up: sessionId });
        } catch (err) {
          if (!(err instanceof WorkflowExecutionAlreadyStartedError)) throw err;
        }
      }
    }
    return { status: outcome.status, prUrl: outcome.prUrl };
  } catch (err) {
    if (err instanceof ContinueAsNew) throw err;
    const cause = err instanceof ActivityFailure ? err.cause : err;
    const reason =
      cause instanceof ApplicationFailure
        ? `${cause.type ?? 'error'}: ${cause.message}`
        : String(cause);
    log.error('ticket work gave up', { session_id: input.sessionId, reason });
    return { failed: true, reason };
  }
}
