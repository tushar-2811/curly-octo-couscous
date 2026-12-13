/**
 * RepoSetupWorkflow: checks one repository's setup, id `repo-setup-<setupId>-<n>`. Started by
 * the web API when a repository is added, changed or checked again. If the worker cannot run
 * containers, the setup stays as it was and says so.
 */
import { ActivityFailure, ApplicationFailure, log, proxyActivities } from '@temporalio/workflow';
import type { Activities } from '../activities';

const { checkRepoSetup } = proxyActivities<Activities>({
  startToCloseTimeout: '45 minutes',
  heartbeatTimeout: '2 minutes',
  retry: { initialInterval: '30 seconds', maximumAttempts: 2, nonRetryableErrorTypes: ['WorkOff'] },
});

export interface RepoSetupInput {
  orgId: string;
  setupId: string;
}

export async function repoSetupWorkflow(
  input: RepoSetupInput,
): Promise<{ status: string; stack: string | null } | { failed: true; reason: string }> {
  try {
    const result = await checkRepoSetup(input);
    log.info('repository setup checked', { setup_id: input.setupId, ...result });
    return result;
  } catch (err) {
    const cause = err instanceof ActivityFailure ? err.cause : err;
    const reason =
      cause instanceof ApplicationFailure
        ? `${cause.type ?? 'error'}: ${cause.message}`
        : String(cause);
    log.error('repository setup check gave up', { setup_id: input.setupId, reason });
    return { failed: true, reason };
  }
}
