import type { PullRequestState, Tx, WorkCheck } from '@aiw/db';

/**
 * The Tasks page: each ticket an AI employee worked on, where it stands, and a scorecard of
 * how its work lands (pull requests merged versus closed, revisions, time to merge, failures).
 * Read-only, from the work sessions and pull requests.
 */

export type TaskState =
  'working' | 'waiting' | 'in_review' | 'merged' | 'closed' | 'failed' | 'done';

export interface TaskPullRequest {
  number: string;
  url: string;
  state: PullRequestState;
  /** Changes made after it opened: review comments and later requests. */
  revisions: number;
  /** Fixes for problems a QA engineer found (not counted as revisions). */
  qa_fixes: number;
  opened_at: Date;
  closed_at: Date | null;
}

export interface Task {
  /** The employee, repository and ticket: one piece of work. */
  key: string;
  employee: { id: string; name: string };
  issue_key: string;
  repo: string;
  state: TaskState;
  /** Its question, while it waits for an answer. */
  question: string | null;
  /** Why the last run stopped, when it failed. */
  error: string | null;
  /** The latest pull request for the ticket, and how many it opened in all. */
  pull_request: TaskPullRequest | null;
  pull_requests: number;
  /** The checks of the last run that ran them. */
  checks: { name: string; ok: boolean }[];
  runs: number;
  /** Time spent working, over all its runs. */
  work_ms: number;
  started_at: Date;
  updated_at: Date;
}

export interface Scorecard {
  days: number;
  pull_requests: { opened: number; merged: number; closed: number; open: number };
  /** Merged out of those merged or closed; null before any is. */
  acceptance: number | null;
  /** Average changes after opening, per merged pull request. */
  revisions_per_merged: number | null;
  /** Median hours from opening to merging. */
  median_hours_to_merge: number | null;
  runs: { total: number; done: number; failed: number; asked: number };
  /** Median minutes of a finished run. */
  median_run_minutes: number | null;
  /** Why runs failed, most common first. */
  failures: { reason: string; count: number }[];
}

const median = (xs: number[]): number | null => {
  if (xs.length === 0) return null;
  const s = [...xs].sort((a, b) => a - b);
  const m = Math.floor(s.length / 2);
  return s.length % 2 ? s[m]! : (s[m - 1]! + s[m]!) / 2;
};
const round1 = (n: number | null) => (n === null ? null : Math.round(n * 10) / 10);

/** At most this many runs are read for one page. */
const MAX_RUNS = 1000;

export async function listTasks(
  trx: Tx,
  options: { days: number; employeeId?: string },
): Promise<{ tasks: Task[]; scorecard: Scorecard }> {
  const since = new Date(Date.now() - options.days * 86_400_000);
  let runsQuery = trx
    .selectFrom('conversations.code_sessions as s')
    .innerJoin('workforce.members as m', 'm.id', 's.employee_id')
    .select([
      's.id',
      's.employee_id',
      'm.display_name',
      's.repo',
      's.issue_key',
      's.status',
      's.error',
      's.question',
      's.checks',
      's.duration_ms',
      's.pull_request_id',
      's.qa_for',
      's.created_at',
      's.updated_at',
    ])
    .where('s.kind', '=', 'change')
    .where('s.issue_key', 'is not', null)
    .where('s.created_at', '>', since);
  if (options.employeeId) runsQuery = runsQuery.where('s.employee_id', '=', options.employeeId);
  const runs = await runsQuery.orderBy('s.created_at', 'desc').limit(MAX_RUNS).execute();

  let prQuery = trx
    .selectFrom('conversations.pull_requests')
    .select([
      'id',
      'employee_id',
      'repo',
      'issue_key',
      'number',
      'url',
      'state',
      'created_at',
      'closed_at',
    ])
    .where('created_at', '>', since);
  if (options.employeeId) prQuery = prQuery.where('employee_id', '=', options.employeeId);
  // Newest first; records made in the same instant (backfilled) by number.
  const prs = (await prQuery.orderBy('created_at', 'desc').execute()).sort(
    (a, b) =>
      b.created_at.getTime() - a.created_at.getTime() || Number(b.number) - Number(a.number),
  );
  // Revisions: runs that changed an open pull request. Fixes for a QA report are counted
  // on their own: they come from testing, not from review.
  const revisions = new Map<string, number>();
  const qaFixes = new Map<string, number>();
  for (const r of runs) {
    if (!r.pull_request_id) continue;
    const counts = r.qa_for ? qaFixes : revisions;
    counts.set(r.pull_request_id, (counts.get(r.pull_request_id) ?? 0) + 1);
  }
  const prOf = (p: (typeof prs)[number]): TaskPullRequest => ({
    number: p.number,
    url: p.url,
    state: p.state,
    revisions: revisions.get(p.id) ?? 0,
    qa_fixes: qaFixes.get(p.id) ?? 0,
    opened_at: p.created_at,
    closed_at: p.closed_at,
  });

  // One task per employee, repository and ticket; runs are newest first.
  const groups = new Map<string, typeof runs>();
  for (const r of runs) {
    const key = `${r.employee_id}:${r.repo}:${r.issue_key}`;
    const g = groups.get(key);
    if (g) g.push(r);
    else groups.set(key, [r]);
  }
  const tasks: Task[] = [...groups.entries()].map(([key, group]) => {
    const latest = group[0]!;
    const own = prs.filter(
      (p) =>
        p.employee_id === latest.employee_id &&
        p.repo === latest.repo &&
        p.issue_key === latest.issue_key,
    );
    const pr = own[0] ?? null;
    const state: TaskState =
      latest.status === 'queued' || latest.status === 'running' || latest.status === 'resumed'
        ? 'working'
        : latest.status === 'waiting'
          ? 'waiting'
          : pr?.state === 'open'
            ? 'in_review'
            : pr?.state === 'merged'
              ? 'merged'
              : pr?.state === 'closed'
                ? 'closed'
                : latest.status === 'failed'
                  ? 'failed'
                  : 'done';
    const checked = group.find((r) => Array.isArray(r.checks) && r.checks.length > 0);
    return {
      key,
      employee: { id: latest.employee_id, name: latest.display_name },
      issue_key: latest.issue_key!,
      repo: latest.repo,
      state,
      question: state === 'waiting' ? latest.question : null,
      // A failure that a later pull request made up for isn't shown.
      error: latest.status === 'failed' && state !== 'in_review' ? latest.error : null,
      pull_request: pr ? prOf(pr) : null,
      pull_requests: own.length,
      checks: ((checked?.checks ?? []) as WorkCheck[]).map((c) => ({ name: c.name, ok: c.ok })),
      runs: group.length,
      work_ms: group.reduce((n, r) => n + (r.duration_ms ?? 0), 0),
      started_at: group.at(-1)!.created_at,
      updated_at: latest.updated_at,
    };
  });
  tasks.sort((a, b) => b.updated_at.getTime() - a.updated_at.getTime());

  const merged = prs.filter((p) => p.state === 'merged');
  const closed = prs.filter((p) => p.state === 'closed');
  const failedRuns = runs.filter((r) => r.status === 'failed');
  const reasons = new Map<string, number>();
  for (const r of failedRuns) {
    const reason = (r.error ?? 'unknown').split('\n')[0]!.slice(0, 160);
    reasons.set(reason, (reasons.get(reason) ?? 0) + 1);
  }
  const scorecard: Scorecard = {
    days: options.days,
    pull_requests: {
      opened: prs.length,
      merged: merged.length,
      closed: closed.length,
      open: prs.filter((p) => p.state === 'open').length,
    },
    acceptance:
      merged.length + closed.length > 0
        ? round1((merged.length / (merged.length + closed.length)) * 100)
        : null,
    revisions_per_merged:
      merged.length > 0
        ? round1(merged.reduce((n, p) => n + (revisions.get(p.id) ?? 0), 0) / merged.length)
        : null,
    median_hours_to_merge: round1(
      median(
        merged
          .filter((p) => p.closed_at)
          .map((p) => (p.closed_at!.getTime() - p.created_at.getTime()) / 3_600_000),
      ),
    ),
    runs: {
      total: runs.length,
      done: runs.filter((r) => r.status === 'done').length,
      failed: failedRuns.length,
      asked: runs.filter((r) => r.status === 'waiting' || r.status === 'resumed').length,
    },
    median_run_minutes: round1(
      median(
        runs
          .filter((r) => r.status === 'done' && r.duration_ms)
          .map((r) => r.duration_ms! / 60_000),
      ),
    ),
    failures: [...reasons.entries()]
      .map(([reason, count]) => ({ reason, count }))
      .sort((a, b) => b.count - a.count)
      .slice(0, 5),
  };
  return { tasks, scorecard };
}
