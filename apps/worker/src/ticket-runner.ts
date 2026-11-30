import type { Database, Kysely } from '@aiw/db';
import {
  noteTicketPollError,
  pollTicketComments,
  TicketError,
  type TicketWriter,
} from '@aiw/engine';
import type { Logger } from '@aiw/logger';
import { type Client, WorkflowExecutionAlreadyStartedError } from '@temporalio/client';

/**
 * Ticket comments as an intake in the worker, for any connected tracker: every
 * `pollSeconds` it reads new comments on recently updated tickets, stores those that address
 * an AI employee, and starts a MessageWorkflow for each. A failed poll is logged and shown on
 * the dashboard; the next poll reads from the same place, so nothing is lost.
 */
export class TicketRunner {
  private timer: NodeJS.Timeout | undefined;
  private running: Promise<void> | null = null;

  constructor(
    private readonly deps: {
      db: Kysely<Database>;
      tracker: TicketWriter;
      client: Client;
      taskQueue: string;
      logger: Logger;
      orgId: string;
      pollSeconds: number;
    },
  ) {}

  start(): void {
    void this.poll();
    this.timer = setInterval(() => void this.poll(), this.deps.pollSeconds * 1000);
    this.deps.logger.info(
      {
        org_id: this.deps.orgId,
        tracker: this.deps.tracker.provider,
        site: this.deps.tracker.site,
        every_s: this.deps.pollSeconds,
      },
      'ticket comment intake started',
    );
  }

  async stop(): Promise<void> {
    clearInterval(this.timer);
    await this.running;
  }

  /** One poll at a time; a tick during a slow poll is skipped. */
  poll(): Promise<void> {
    if (this.running) return this.running;
    this.running = this.once().finally(() => {
      this.running = null;
    });
    return this.running;
  }

  private async once(): Promise<void> {
    const { orgId, tracker } = this.deps;
    try {
      const r = await pollTicketComments(
        { db: this.deps.db, tracker, logger: this.deps.logger },
        orgId,
      );
      for (const id of r.messageIds) await this.startWorkflow(id);
    } catch (err) {
      const code = err instanceof TicketError ? err.code : 'unknown';
      const level = err instanceof TicketError && err.retryable ? 'warn' : 'error';
      this.deps.logger[level](
        { err, code, org_id: orgId, tracker: tracker.provider },
        'reading ticket comments failed',
      );
      await noteTicketPollError(
        this.deps.db,
        orgId,
        tracker,
        err instanceof Error ? err.message : String(err),
      ).catch(() => undefined);
    }
  }

  private async startWorkflow(messageId: string): Promise<void> {
    try {
      await this.deps.client.workflow.start('messageWorkflow', {
        workflowId: `message-${messageId}`,
        taskQueue: this.deps.taskQueue,
        args: [{ orgId: this.deps.orgId, messageId }],
      });
    } catch (err) {
      if (!(err instanceof WorkflowExecutionAlreadyStartedError)) throw err;
    }
  }
}
