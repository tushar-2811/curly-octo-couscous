import type { Database, Kysely } from '@aiw/db';
import {
  noteTicketPollError,
  pollTicketComments,
  TicketError,
  type TicketDirectory,
} from '@aiw/engine';
import type { Logger } from '@aiw/logger';
import { type Client, WorkflowExecutionAlreadyStartedError } from '@temporalio/client';

/**
 * Ticket comments as an intake in the worker. Every `pollSeconds` it asks the directory who
 * reads ticket comments (AI employees with it switched on, grouped by organization and
 * tool), reads new comments on recently updated tickets with one of their accounts, stores
 * those that address one of them, and starts a MessageWorkflow for each. A failed poll is
 * logged and shown on the dashboard; the next poll reads from the same place.
 */
export class TicketRunner {
  private timer: NodeJS.Timeout | undefined;
  private running: Promise<void> | null = null;

  constructor(
    private readonly deps: {
      db: Kysely<Database>;
      directory: TicketDirectory;
      client: Client;
      taskQueue: string;
      logger: Logger;
      pollSeconds: number;
    },
  ) {}

  start(): void {
    void this.poll();
    this.timer = setInterval(() => void this.poll(), this.deps.pollSeconds * 1000);
    this.deps.logger.info({ every_s: this.deps.pollSeconds }, 'ticket comment intake started');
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
    let groups;
    try {
      groups = await this.deps.directory.commentReaders();
    } catch (err) {
      this.deps.logger.error({ err }, 'could not list who reads ticket comments');
      return;
    }
    for (const g of groups) {
      try {
        const r = await pollTicketComments(
          { db: this.deps.db, tracker: g.tracker, logger: this.deps.logger },
          g.orgId,
          new Date(),
          g.employeeIds,
        );
        for (const id of r.messageIds) await this.startWorkflow(g.orgId, id);
      } catch (err) {
        const code = err instanceof TicketError ? err.code : 'unknown';
        const level = err instanceof TicketError && err.retryable ? 'warn' : 'error';
        this.deps.logger[level](
          { err, code, org_id: g.orgId, tracker: g.tracker.provider },
          'reading ticket comments failed',
        );
        await noteTicketPollError(
          this.deps.db,
          g.orgId,
          g.tracker,
          err instanceof Error ? err.message : String(err),
        ).catch(() => undefined);
      }
    }
  }

  private async startWorkflow(orgId: string, messageId: string): Promise<void> {
    try {
      await this.deps.client.workflow.start('messageWorkflow', {
        workflowId: `message-${messageId}`,
        taskQueue: this.deps.taskQueue,
        args: [{ orgId, messageId }],
      });
    } catch (err) {
      if (!(err instanceof WorkflowExecutionAlreadyStartedError)) throw err;
    }
  }
}
