import { withTenant, type Database, type Kysely } from '@aiw/db';
import { checkPullRequest, openPullRequests, type ReviewDeps } from '@aiw/engine';
import type { Logger } from '@aiw/logger';
import { trackEvent } from '@aiw/platform';
import { type Client, WorkflowExecutionAlreadyStartedError } from '@temporalio/client';

/**
 * Review comments on the pull requests AI employees opened. Every `pollSeconds` it checks the
 * open ones (least recently checked first); each new revision runs in a TicketWorkWorkflow,
 * like the work that opened the pull request. A failed check is logged and recorded on the
 * pull request; the next poll tries again.
 */
export class ReviewRunner {
  private timer: NodeJS.Timeout | undefined;
  private running: Promise<void> | null = null;

  constructor(
    private readonly deps: {
      db: Kysely<Database>;
      reviews: ReviewDeps;
      client: Client;
      taskQueue: string;
      logger: Logger;
      pollSeconds: number;
      /** Most pull requests checked in one poll. */
      perPoll?: number;
    },
  ) {}

  start(): void {
    void this.poll();
    this.timer = setInterval(() => void this.poll(), this.deps.pollSeconds * 1000);
    this.deps.logger.info(
      {
        every_s: this.deps.pollSeconds,
        quiet_s: Math.round(this.deps.reviews.quietMs / 1000),
        max_revisions: this.deps.reviews.maxRevisions,
      },
      'pull request review watcher started',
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
    let open;
    try {
      open = await openPullRequests(this.deps.db, this.deps.perPoll ?? 50);
    } catch (err) {
      this.deps.logger.error({ err }, 'could not list open pull requests');
      return;
    }
    for (const pr of open) {
      try {
        const r = await checkPullRequest(this.deps.reviews, {
          orgId: pr.org_id,
          pullRequestId: pr.id,
        });
        if (r.action === 'revise') await this.startRevision(pr.org_id, r.sessionId);
        if (r.action !== 'none') await this.recordEvent(pr.org_id, pr.id, r);
      } catch (err) {
        this.deps.logger.error(
          { err, org_id: pr.org_id, pull_request_id: pr.id },
          'checking a pull request for review comments failed',
        );
      }
    }
  }

  /** pr_merged / pr_closed_unmerged once per pull request; pr_revision_requested per revision. */
  private async recordEvent(
    orgId: string,
    pullRequestId: string,
    r: Awaited<ReturnType<typeof checkPullRequest>>,
  ): Promise<void> {
    try {
      const pr = await withTenant(this.deps.db, orgId, (trx) =>
        trx
          .selectFrom('conversations.pull_requests')
          .select(['employee_id', 'host', 'revisions', 'created_at'])
          .where('id', '=', pullRequestId)
          .executeTakeFirst(),
      );
      if (!pr) return;
      const base = { source: 'worker' as const, orgId, employeeId: pr.employee_id };
      if (r.action === 'closed') {
        await trackEvent(this.deps.db, {
          ...base,
          name: r.state === 'merged' ? 'pr_merged' : 'pr_closed_unmerged',
          dedupeKey: `pr_closed:${pullRequestId}`,
          properties: {
            host: pr.host,
            revisions: pr.revisions,
            hours_open: Math.round((Date.now() - pr.created_at.getTime()) / 36e5),
          },
        });
      } else if (r.action === 'revise') {
        await trackEvent(this.deps.db, {
          ...base,
          name: 'pr_revision_requested',
          dedupeKey: `pr_revision_requested:${r.sessionId}`,
          properties: { host: pr.host, comments: r.comments, revision: pr.revisions },
        });
      }
    } catch (err) {
      this.deps.logger.warn(
        { err, org_id: orgId, pull_request_id: pullRequestId },
        'could not record a pull request event',
      );
    }
  }

  private async startRevision(orgId: string, sessionId: string): Promise<void> {
    try {
      await this.deps.client.workflow.start('ticketWorkWorkflow', {
        workflowId: `ticket-work-${sessionId}`,
        taskQueue: this.deps.taskQueue,
        args: [{ orgId, sessionId }],
      });
      this.deps.logger.info({ org_id: orgId, session_id: sessionId }, 'revision started');
    } catch (err) {
      if (!(err instanceof WorkflowExecutionAlreadyStartedError)) throw err;
    }
  }
}
