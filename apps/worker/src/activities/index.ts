import { withTenant, type Database, type Kysely } from '@aiw/db';
import {
  claimWorkSlot,
  EngineError,
  extractConversationFacts,
  holdForNewer,
  settleWait,
  standDownForNewer,
  checkRepoSetup,
  processMessage,
  queueTicketWork,
  resumeTicketWork,
  runTicketWork,
  sendQueuedReplies,
  sendReply,
  type ChannelSender,
  type CodeDeps,
  type Embedder,
  type StructuredLlm,
  type TicketDirectory,
  type TicketReader,
  type SetupDeps,
  type TicketWriter,
  type WorkDeps,
  type WorkOutcome,
} from '@aiw/engine';
import type { Logger } from '@aiw/logger';
import { trackEvent, type ProductEvent } from '@aiw/platform';
import { ApplicationFailure } from '@temporalio/common';
import { Context } from '@temporalio/activity';
import { continueOnboarding } from '@aiw/workforce';

export interface ActivityDeps {
  logger: Logger;
  /** Absent in tests that only exercise ping. */
  db?: Kysely<Database>;
  /** Message engine models; null when their keys are not set. */
  llm?: StructuredLlm | null;
  embedder?: Embedder | null;
  tickets?: TicketReader | null;
  /** Changing tickets; null unless enabled. */
  ticketWriter?: TicketWriter | null;
  ticketActionsPerHour?: number;
  /** Each employee's own ticket tracker account. */
  ticketDirectory?: TicketDirectory | null;
  /** Code questions, answered by the employee's coding agent. */
  code?: CodeDeps | null;
  /** A sender per channel that is set up (message source → sender). */
  senders?: Record<string, ChannelSender>;
  /** Ticket work: writing the code for tickets in containers. Null when off. */
  work?: WorkDeps | null;
  /** Repository setup checks (in the same containers). Null when off. */
  setup?: SetupDeps | null;
}

export interface MessageOutcome {
  action: string;
  status: string;
  replies: number;
  alreadyDecided: boolean;
  /** Ticket work the message queued: each runs in its own workflow. */
  workIds: string[];
  /** Read together with this newer message from the same sender (not processed alone). */
  mergedInto?: string;
}

/** Activities get their dependencies injected, so tests can pass fakes. */
export function createActivities(deps: ActivityDeps) {
  const requireDb = () => {
    if (!deps.db) throw new Error('Database is not configured for this worker');
    return deps.db;
  };
  /** Product analytics; a failure is logged and never fails the activity. */
  const record = async (event: Omit<ProductEvent, 'source'>) => {
    if (!deps.db) return;
    try {
      await trackEvent(deps.db, { ...event, source: 'worker' });
    } catch (err) {
      deps.logger.warn({ err, event: event.name }, 'could not record a product event');
    }
  };
  /** ticket_work_finished: how a piece of ticket work ended, once per session. */
  const recordWorkOutcome = async (
    input: { orgId: string; sessionId: string },
    outcome: WorkOutcome,
  ) => {
    if (!deps.db) return;
    try {
      const session = await withTenant(deps.db, input.orgId, (trx) =>
        trx
          .selectFrom('conversations.code_sessions')
          .select([
            'employee_id',
            'host',
            'rounds',
            'duration_ms',
            'started_at',
            'finished_at',
            'continues',
            'pull_request_id',
          ])
          .where('id', '=', input.sessionId)
          .executeTakeFirst(),
      );
      if (!session) return;
      const seconds =
        session.started_at && session.finished_at
          ? Math.round((session.finished_at.getTime() - session.started_at.getTime()) / 1000)
          : null;
      await record({
        name: 'ticket_work_finished',
        orgId: input.orgId,
        employeeId: session.employee_id,
        dedupeKey: `ticket_work_finished:${input.sessionId}`,
        properties: {
          status: outcome.status,
          pr_opened: Boolean(outcome.prUrl),
          kind: session.pull_request_id ? 'revision' : session.continues ? 'answered' : 'new',
          host: session.host,
          rounds: session.rounds,
          seconds,
        },
      });
    } catch (err) {
      deps.logger.warn(
        { err, session_id: input.sessionId },
        'could not record ticket work outcome',
      );
    }
  };

  return {
    async ping(message: string): Promise<string> {
      deps.logger.info({ message }, 'ping activity');
      return `pong: ${message}`;
    },

    /**
     * Move a linked employee on to connecting its tools (identity_connected →
     * integrations_pending). Idempotent, so Temporal can retry it safely.
     */
    async continueOnboarding(input: { orgId: string; memberId: string }): Promise<string> {
      const state = await withTenant(requireDb(), input.orgId, (trx) =>
        continueOnboarding(
          trx,
          { orgId: input.orgId, actorMemberId: null, requestId: null },
          input.memberId,
        ),
      );
      deps.logger.info({ employee_id: input.memberId, state }, 'onboarding continued');
      return state;
    },

    /**
     * Classify, decide, remember and draft a reply for one received message. Safe to run
     * again: a decided message returns its decision. A temporary model failure throws, so
     * Temporal retries with backoff; the message stays "failed" (needs review) meanwhile.
     */
    async processInboundMessage(input: {
      orgId: string;
      messageId: string;
    }): Promise<MessageOutcome> {
      try {
        const result = await processMessage(
          {
            db: requireDb(),
            llm: deps.llm ?? null,
            embedder: deps.embedder ?? null,
            tickets: deps.tickets ?? null,
            ticketWriter: deps.ticketWriter ?? null,
            ticketDirectory: deps.ticketDirectory ?? null,
            code: deps.code ?? null,
            work: deps.work ? (request) => queueTicketWork(deps.work!, request) : null,
            // An answer to a question its ticket work asked carries that work on.
            resumeWork: deps.work ? (request) => resumeTicketWork(deps.work!, request) : null,
            ...(deps.ticketActionsPerHour
              ? { ticketActionsPerHour: deps.ticketActionsPerHour }
              : {}),
            logger: deps.logger,
            ...(deps.senders && Object.keys(deps.senders).length > 0
              ? {
                  deliverNow: (reply) =>
                    sendReply(
                      { db: requireDb(), senders: deps.senders!, logger: deps.logger },
                      input.orgId,
                      reply.id,
                    ),
                }
              : {}),
          },
          input.orgId,
          input.messageId,
        );
        if (!result.alreadyDecided && result.message.status !== 'failed') {
          await record({
            name: 'message_handled',
            orgId: input.orgId,
            employeeId: result.message.employee_id,
            dedupeKey: `message_handled:${input.messageId}`,
            properties: {
              channel: result.message.source,
              action: result.decision.action,
              replies: result.replies.length,
              work_queued: result.workIds.length,
            },
          });
        }
        if (result.message.status === 'failed') {
          throw ApplicationFailure.retryable(
            result.message.last_error ?? 'Message processing failed',
            'MessageRetry',
          );
        }
        return {
          action: result.decision.action,
          status: result.message.status,
          replies: result.replies.length,
          alreadyDecided: result.alreadyDecided,
          workIds: result.workIds,
        };
      } catch (err) {
        if (err instanceof EngineError) {
          // Retrying cannot fix a missing message or a recipient that is not an AI employee.
          throw ApplicationFailure.nonRetryable(err.message, `Engine:${err.code}`);
        }
        throw err;
      }
    },

    /**
     * Pull decisions, action items and other durable facts out of a quiet conversation.
     * A model failure throws so Temporal retries; the cursor only moves on success.
     */
    async extractFacts(input: {
      orgId: string;
      employeeId: string;
      conversationKey: string;
    }): Promise<{ read: number; added: number; superseded: number }> {
      if (!deps.llm) {
        throw ApplicationFailure.nonRetryable('No language model is configured', 'NoModel');
      }
      const result = await extractConversationFacts(
        { db: requireDb(), llm: deps.llm, embedder: deps.embedder ?? null, logger: deps.logger },
        input.orgId,
        input.employeeId,
        input.conversationKey,
      );
      return { read: result.read, added: result.added.length, superseded: result.superseded };
    },

    /**
     * Do one queued piece of ticket work, start to pull request (it takes minutes). It
     * heartbeats so a lost worker is noticed; a retried run reports a finished session
     * instead of doing it again.
     */
    /**
     * Take one of the employee's work slots before ticket work starts. 'busy': every slot is
     * taken, so the workflow waits and asks again. Without ticket work on this worker: 'go'
     * (doTicketWork then says it is off).
     */
    async claimWorkSlot(input: {
      orgId: string;
      sessionId: string;
    }): Promise<'claimed' | 'busy' | 'go'> {
      if (!deps.work) return 'go';
      return claimWorkSlot(deps.work, input);
    },

    async doTicketWork(input: { orgId: string; sessionId: string }): Promise<WorkOutcome> {
      if (!deps.work) {
        throw ApplicationFailure.nonRetryable('Ticket work is off on this worker', 'WorkOff');
      }
      const beat = setInterval(() => {
        try {
          Context.current().heartbeat();
        } catch {
          // Not running inside an activity (tests).
        }
      }, 20_000);
      try {
        const outcome = await runTicketWork(deps.work, input);
        await recordWorkOutcome(input, outcome);
        return outcome;
      } finally {
        clearInterval(beat);
      }
    },

    /**
     * Check one repository's setup: kind of project, install and checks in a container,
     * what it still needs. Heartbeats like ticket work; a retry checks again.
     */
    async checkRepoSetup(input: {
      orgId: string;
      setupId: string;
    }): Promise<{ status: string; stack: string | null }> {
      if (!deps.setup) {
        throw ApplicationFailure.nonRetryable(
          'Repository checks are off on this worker (Docker is needed)',
          'WorkOff',
        );
      }
      const beat = setInterval(() => {
        try {
          Context.current().heartbeat();
        } catch {
          // Not running inside an activity (tests).
        }
      }, 20_000);
      try {
        const row = await checkRepoSetup(deps.setup, input);
        return { status: row.status, stack: row.stack_label };
      } finally {
        clearInterval(beat);
      }
    },

    /**
     * How long a message still waits for the sender to stop typing (ms; 0: go on now). The
     * workflow sleeps that long with a durable timer.
     */
    async messageQuietWait(input: { orgId: string; messageId: string }): Promise<number> {
      return settleWait(requireDb(), input.orgId, input.messageId);
    },

    /**
     * After the wait: when the sender wrote again in this conversation, this message is read
     * with their newer one and is not processed on its own.
     */
    async standDownForNewerMessage(input: {
      orgId: string;
      messageId: string;
    }): Promise<{ mergedInto: string | null }> {
      return standDownForNewer(requireDb(), input.orgId, input.messageId, deps.logger);
    },

    /**
     * Before sending: when the sender wrote again while the reply was written, hold the
     * reply; the newer message's reply covers both.
     */
    async holdRepliesForNewerMessage(input: {
      orgId: string;
      messageId: string;
    }): Promise<{ held: number; mergedInto: string | null }> {
      return holdForNewer(requireDb(), input.orgId, input.messageId, deps.logger);
    },

    /**
     * Send a message's queued replies on its channel. Safe to retry: each channel finds a
     * reply it already delivered. Temporary failures throw so Temporal tries again; others
     * mark the reply failed.
     */
    async sendReplies(input: {
      orgId: string;
      messageId: string;
    }): Promise<{ sent: number; failed: number }> {
      return sendQueuedReplies(
        { db: requireDb(), senders: deps.senders ?? {}, logger: deps.logger },
        input.orgId,
        input.messageId,
      );
    },
  };
}

export type Activities = ReturnType<typeof createActivities>;
