import { ExternalLink } from 'lucide-react';
import { Badge } from '@/components/ui/badge';
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card';
import { Skeleton } from '@/components/ui/skeleton';
import { apiFetch } from '@/lib/api';
import { ApiError } from '@/lib/api-error';
import type { TicketWork } from '@/lib/types';
import { formatDateTime } from '@/lib/utils';

const STATUS: Record<
  TicketWork['status'],
  { label: string; variant: 'outline' | 'solid' | 'muted' | 'danger' }
> = {
  queued: { label: 'Waiting to start', variant: 'muted' },
  running: { label: 'Working on it', variant: 'outline' },
  waiting: { label: 'Waiting for an answer', variant: 'danger' },
  resumed: { label: 'Answered, carrying on', variant: 'muted' },
  done: { label: 'Pull request open', variant: 'solid' },
  failed: { label: 'Not finished', variant: 'danger' },
};

/** A QA run's badge: its verdict, not the session's status. */
function qaStatus(qa: NonNullable<TicketWork['qa']>): (typeof STATUS)[TicketWork['status']] {
  return qa.verdict === 'passed'
    ? { label: 'QA passed', variant: 'solid' }
    : qa.verdict === 'failed'
      ? { label: 'QA found problems', variant: 'danger' }
      : { label: 'Couldn’t test', variant: 'danger' };
}

/** What a QA run tested and found. Problems are in red; the rest stays grey. */
function QaResult({ qa }: { qa: NonNullable<TicketWork['qa']> }) {
  const total = qa.passed + qa.failed + qa.flaky;
  return (
    <div className="space-y-1">
      <p className="text-gray-600">
        Tested{' '}
        {qa.tested_url ? (
          <a
            href={qa.tested_url}
            target="_blank"
            rel="noreferrer"
            className="inline-flex items-center gap-1 underline underline-offset-2 [overflow-wrap:anywhere]"
          >
            {qa.tested_url}
            <ExternalLink className="size-3" aria-hidden />
          </a>
        ) : (
          `the ${qa.tested_branch} branch (no open pull request)`
        )}
        {qa.verdict !== 'blocked' &&
          ` · ${qa.failed === 0 ? `all ${total} tests passed` : `${qa.failed} of ${total} tests failed`}${qa.flaky > 0 ? ` · ${qa.flaky} passed on a retry` : ''}`}
      </p>
      {qa.verdict === 'blocked' && qa.blocked && (
        <p role="alert" className="text-red-600">
          Couldn’t test: {qa.blocked}
        </p>
      )}
      {qa.bugs.length > 0 && (
        <ul role="alert" className="list-disc pl-5 text-red-600">
          {qa.bugs.map((b) => (
            <li key={b.title}>
              {b.title} ({b.severity})
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}

const minutes = (ms: number | null) => (ms ? `${Math.max(1, Math.round(ms / 60_000))} min` : null);

/**
 * Ticket work: tickets the employee was asked to do, each ending in a pull request or in
 * what stopped it. Read-only: the work runs on its own, within its guardrails.
 */
export async function TicketWorkCard({
  employeeId,
  name,
  qa = false,
}: {
  employeeId: string;
  name: string;
  /** A QA engineer: it tests tickets instead of writing their code. */
  qa?: boolean;
}) {
  let work: TicketWork[];
  try {
    ({ work } = await apiFetch<{ work: TicketWork[] }>(`/v1/employees/${employeeId}/work`));
  } catch (err) {
    return (
      <Card>
        <CardHeader>
          <CardTitle>Ticket work</CardTitle>
        </CardHeader>
        <CardContent className="text-sm">
          <p role="alert" className="font-semibold text-red-600">
            Error: couldn’t load the ticket work.{' '}
            {err instanceof ApiError && err.detail ? err.detail : 'Try again in a moment.'}
            {err instanceof ApiError && err.requestId ? ` (request ${err.requestId})` : ''}
          </p>
        </CardContent>
      </Card>
    );
  }
  return (
    <Card>
      <CardHeader>
        <CardTitle>Ticket work</CardTitle>
      </CardHeader>
      <CardContent className="space-y-3 text-sm">
        <p className="text-gray-600">
          {qa
            ? `Ask ${name} to test a ticket (“can you test PF-123?”) in Chat, email or a Jira comment. It tests the ticket’s pull request end to end in a browser and posts a QA report on the ticket. It never changes the app’s code.`
            : `Ask ${name} to do a ticket (“can you do PF-123?”) in Chat, email or a Jira comment. It writes the code on its own branch, runs the checks in a container and opens a pull request for review. It never merges.`}
        </p>
        {work.length === 0 ? (
          <p className="text-gray-600">No ticket work yet.</p>
        ) : (
          <ul className="divide-y divide-gray-300 rounded-md border border-gray-300">
            {work.map((w) => {
              const s = w.qa ? qaStatus(w.qa) : STATUS[w.status];
              const failedChecks = w.checks.filter((c) => !c.ok);
              return (
                <li key={w.id} className="space-y-1 px-4 py-3">
                  <div className="flex flex-wrap items-center gap-2">
                    <span className="font-medium">{w.issue_key ?? 'Ticket'}</span>
                    <span className="text-gray-600">in {w.repo}</span>
                    <Badge variant={s.variant}>{s.label}</Badge>
                    <span className="ml-auto text-gray-600">{formatDateTime(w.created_at)}</span>
                  </div>
                  {w.pr_url && (
                    <a
                      href={w.pr_url}
                      target="_blank"
                      rel="noreferrer"
                      className="inline-flex items-center gap-1 underline underline-offset-2 [overflow-wrap:anywhere]"
                    >
                      {w.pr_url}
                      <ExternalLink className="size-3" aria-hidden />
                    </a>
                  )}
                  {w.qa && <QaResult qa={w.qa} />}
                  {w.evidence_url && (
                    <a
                      href={w.evidence_url}
                      target="_blank"
                      rel="noreferrer"
                      className="inline-flex items-center gap-1 text-gray-600 underline underline-offset-2 hover:text-black"
                    >
                      Evidence in Google Drive
                      <ExternalLink className="size-3" aria-hidden />
                    </a>
                  )}
                  {w.status === 'waiting' && w.question && (
                    <p role="alert" className="text-red-600">
                      Asked: {w.question} Reply in the conversation or on the ticket and it carries
                      on.
                    </p>
                  )}
                  {w.pull_request_id ? (
                    <p className="text-gray-600">
                      Changes for review comments on its pull request.
                    </p>
                  ) : (
                    w.continues && <p className="text-gray-600">Carrying on after an answer.</p>
                  )}
                  {w.status === 'failed' && w.error && w.qa?.verdict !== 'blocked' && (
                    <p role="alert" className="text-red-600">
                      Error: {w.error}
                    </p>
                  )}
                  <p className="text-gray-600">
                    {[
                      w.work_branch && `${w.work_branch} from ${w.base_branch ?? 'main'}`,
                      w.rounds > 0 && `${w.rounds} round${w.rounds === 1 ? '' : 's'}`,
                      w.checks.length > 0 &&
                        (failedChecks.length > 0
                          ? `failing: ${failedChecks.map((c) => c.name).join(', ')}`
                          : `checks passed: ${w.checks.map((c) => c.name).join(', ')}`),
                      minutes(w.duration_ms),
                    ]
                      .filter(Boolean)
                      .join(' · ')}
                  </p>
                </li>
              );
            })}
          </ul>
        )}
      </CardContent>
    </Card>
  );
}

export function TicketWorkSkeleton() {
  return (
    <Card aria-busy="true" aria-label="Loading ticket work">
      <CardHeader>
        <CardTitle>Ticket work</CardTitle>
      </CardHeader>
      <CardContent className="space-y-2">
        <Skeleton className="h-4 w-2/3" />
        <Skeleton className="h-16 w-full" />
      </CardContent>
    </Card>
  );
}
