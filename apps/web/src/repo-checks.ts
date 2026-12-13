import type { Logger } from '@aiw/logger';
import { Client, Connection } from '@temporalio/client';

/**
 * Starts repository setup checks in the worker (apps/worker/src/workflows/setup.ts). One
 * workflow per setup: checking again replaces a check that is still running.
 */
export interface RepoChecks {
  start(orgId: string, setupId: string): Promise<void>;
}

export const REPO_SETUP_WORKFLOW = 'repoSetupWorkflow';

export class TemporalRepoChecks implements RepoChecks {
  private client: Promise<Client> | null = null;

  constructor(
    private readonly options: { address: string; namespace: string; taskQueue: string },
    private readonly logger: Logger,
  ) {}

  private getClient(): Promise<Client> {
    this.client ??= Connection.connect({
      address: this.options.address,
      connectTimeout: '5 seconds',
    })
      .then((connection) => new Client({ connection, namespace: this.options.namespace }))
      .catch((err: unknown) => {
        this.client = null;
        throw err;
      });
    return this.client;
  }

  async start(orgId: string, setupId: string): Promise<void> {
    const client = await this.getClient();
    const handle = await client.workflow.start(REPO_SETUP_WORKFLOW, {
      workflowId: `repo-setup-${setupId}`,
      taskQueue: this.options.taskQueue,
      args: [{ orgId, setupId }],
      workflowIdConflictPolicy: 'TERMINATE_EXISTING',
    });
    this.logger.info(
      { setup_id: setupId, workflow_id: handle.workflowId },
      'repository check started',
    );
  }
}
