import { CircleAlert, ExternalLink, GitPullRequest, ListChecks } from 'lucide-react';
import type { Metadata } from 'next';
import Link from 'next/link';
import { LoadError } from '@/components/load-error';
import { PageHeader } from '@/components/page-header';
import { Badge } from '@/components/ui/badge';
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card';
import { EmptyState } from '@/components/ui/states';
import { listEmployees } from '@/lib/structure';
import { getTasks, TASK_DAYS, type Scorecard, type TaskRow, type TaskState } from '@/lib/tasks';
import type { Employee } from '@/lib/types';
import { cn, formatDateTime } from '@/lib/utils';

export const metadata: Metadata = { title: 'Tasks' };
export const dynamic = 'force-dynamic';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const STATE_LABELS: Record<TaskState, string> = {
  working: 'Working',
  waiting: 'Waiting for an answer',
  in_review: 'In review',
  merged: 'Merged',
  closed: 'Closed without merging',
  failed: 'Failed',
  done: 'Done',
};

export default async function TasksPage({
  searchParams,
}: {
  searchParams: Promise<{ days?: string; employee?: string }>;
}) {
  const sp = await searchParams;
  const days = TASK_DAYS.find((d) => String(d) === sp.days) ?? 30;
  const employeeId = sp.employee && UUID.test(sp.employee) ? sp.employee : undefined;

  const header = (
    <PageHeader
      title="Tasks"
      description="Tickets your AI employees worked on, where each stands, and how their pull requests land."
    />
  );
  let page: Awaited<ReturnType<typeof getTasks>>;
  let employees: Employee[];
  try {
    [page, employees] = await Promise.all([getTasks(days, employeeId), listEmployees()]);
    employees = employees.filter((e) => e.status !== 'terminated');
  } catch (err) {
    return (
      <>
        {header}
        <LoadError error={err} what="tasks" />
      </>
    );
  }
  const href = (over: { days?: number; employee?: string | null }) => {
    const qs = new URLSearchParams();
    qs.set('days', String(over.days ?? days));
    const e = over.employee === undefined ? employeeId : over.employee;
    if (e) qs.set('employee', e);
    return `/tasks?${qs.toString()}`;
  };

  return (
    <>
      {header}
      <nav
        aria-label="Filters"
        className="mb-6 flex flex-wrap items-center gap-x-6 gap-y-2 text-sm"
      >
        <div className="flex items-center gap-1">
          <span className="mr-1 text-gray-600">Period</span>
          {TASK_DAYS.map((d) => (
            <FilterLink key={d} href={href({ days: d })} active={d === days}>
              {d} days
            </FilterLink>
          ))}
        </div>
        {employees.length > 1 && (
          <div className="flex flex-wrap items-center gap-1">
            <span className="mr-1 text-gray-600">Employee</span>
            <FilterLink href={href({ employee: null })} active={!employeeId}>
              All
            </FilterLink>
            {employees.map((e) => (
              <FilterLink key={e.id} href={href({ employee: e.id })} active={e.id === employeeId}>
                {e.display_name}
              </FilterLink>
            ))}
          </div>
        )}
      </nav>
      <ScorecardView s={page.scorecard} />
      <Card className="mt-6">
        <CardHeader>
          <CardTitle>Tickets</CardTitle>
        </CardHeader>
        <CardContent>
          {page.tasks.length === 0 ? (
            <EmptyState
              icon={ListChecks}
              title={`No ticket work in the last ${days} days`}
              description="Tickets appear here when someone asks an AI employee to work on one, in Google Chat or on the ticket."
            />
          ) : (
            <ul className="divide-y divide-gray-300">
              {page.tasks.map((t) => (
                <TaskItem key={t.key} task={t} />
              ))}
            </ul>
          )}
        </CardContent>
      </Card>
    </>
  );
}

function FilterLink({
  href,
  active,
  children,
}: {
  href: string;
  active: boolean;
  children: React.ReactNode;
}) {
  return (
    <Link
      href={href}
      aria-current={active ? 'page' : undefined}
      className={cn(
        'rounded border px-2 py-0.5',
        active ? 'border-black bg-black text-white' : 'border-gray-300 hover:border-black',
      )}
    >
      {children}
    </Link>
  );
}

const show = (n: number | null, unit = '') => (n === null ? '–' : `${n}${unit}`);

function ScorecardView({ s }: { s: Scorecard }) {
  const decided = s.pull_requests.merged + s.pull_requests.closed;
  const stats: { label: string; value: string; hint: string }[] = [
    {
      label: 'Pull requests accepted',
      value: show(s.acceptance, '%'),
      hint:
        decided > 0
          ? `${s.pull_requests.merged} merged, ${s.pull_requests.closed} closed without merging`
          : 'None merged or closed yet',
    },
    {
      label: 'Pull requests opened',
      value: String(s.pull_requests.opened),
      hint: `${s.pull_requests.open} still open`,
    },
    {
      label: 'Changes after opening',
      value: show(s.revisions_per_merged),
      hint: 'Average per merged pull request',
    },
    {
      label: 'Time to merge',
      value: show(s.median_hours_to_merge, ' h'),
      hint: 'Median, from opening',
    },
    {
      label: 'Runs',
      value: String(s.runs.total),
      hint: `${s.runs.done} finished, ${s.runs.asked} asked a question, ${s.runs.failed} failed`,
    },
    {
      label: 'Run time',
      value: show(s.median_run_minutes, ' min'),
      hint: 'Median of a finished run',
    },
  ];
  return (
    <section aria-label={`Scorecard, last ${s.days} days`}>
      <dl className="grid gap-4 sm:grid-cols-2 lg:grid-cols-3">
        {stats.map((x) => (
          <div key={x.label} className="rounded-md border border-gray-300 p-4">
            <dt className="text-xs text-gray-600">{x.label}</dt>
            <dd className="mt-1 text-2xl font-semibold tracking-tight">{x.value}</dd>
            <dd className="mt-1 text-xs text-gray-600">{x.hint}</dd>
          </div>
        ))}
      </dl>
      {s.failures.length > 0 && (
        <div role="alert" className="mt-4 rounded-md border border-red-600 p-4">
          <p className="flex items-center gap-1.5 text-sm font-semibold text-red-600">
            <CircleAlert className="size-4" aria-hidden />
            Why runs failed
          </p>
          <ul className="mt-2 space-y-1 text-sm">
            {s.failures.map((f) => (
              <li key={f.reason} className="[overflow-wrap:anywhere]">
                <span className="font-medium text-red-600">{f.count}×</span> {f.reason}
              </li>
            ))}
          </ul>
        </div>
      )}
    </section>
  );
}

const minutes = (ms: number) =>
  ms < 60_000 ? `${Math.max(1, Math.round(ms / 1000))} s` : `${Math.round(ms / 60_000)} min`;

function TaskItem({ task: t }: { task: TaskRow }) {
  const pr = t.pull_request;
  return (
    <li className="py-4">
      <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
        {t.ticket_url ? (
          <a
            href={t.ticket_url}
            target="_blank"
            rel="noreferrer"
            className="inline-flex items-center gap-1 font-semibold underline underline-offset-2 hover:text-gray-600"
          >
            {t.issue_key}
            <ExternalLink className="size-3.5" aria-hidden />
          </a>
        ) : (
          <span className="font-semibold">{t.issue_key}</span>
        )}
        <Badge
          variant={t.state === 'failed' ? 'danger' : t.state === 'merged' ? 'solid' : 'outline'}
        >
          {STATE_LABELS[t.state]}
        </Badge>
        <span className="text-sm text-gray-600">
          <Link href={`/employees/${t.employee.id}`} className="hover:text-black hover:underline">
            {t.employee.name}
          </Link>{' '}
          · {t.repo}
        </span>
      </div>
      {pr && (
        <p className="mt-1 flex flex-wrap items-center gap-x-2 text-sm">
          <GitPullRequest className="size-4" aria-hidden />
          <a
            href={pr.url}
            target="_blank"
            rel="noreferrer"
            className="underline underline-offset-2 hover:text-gray-600"
          >
            Pull request #{pr.number}
          </a>
          <span className="text-gray-600">
            {pr.state === 'open' ? 'open' : pr.state === 'merged' ? 'merged' : 'closed'}
            {pr.revisions > 0
              ? ` · ${pr.revisions} ${pr.revisions === 1 ? 'change' : 'changes'} after opening`
              : ''}
            {pr.qa_fixes > 0
              ? ` · ${pr.qa_fixes} ${pr.qa_fixes === 1 ? 'fix' : 'fixes'} after QA`
              : ''}
            {t.pull_requests > 1 ? ` · ${t.pull_requests} pull requests for this ticket` : ''}
          </span>
        </p>
      )}
      {t.question && (
        <p className="mt-1 text-sm [overflow-wrap:anywhere]">
          <span className="text-gray-600">Asked: </span>
          {t.question}
        </p>
      )}
      {t.error && (
        <p
          role="alert"
          className="mt-1 text-sm font-semibold text-red-600 [overflow-wrap:anywhere]"
        >
          Error: {t.error}
        </p>
      )}
      <p className="mt-1 text-xs text-gray-600">
        {t.checks.length > 0
          ? `Checks: ${t.checks.map((c) => `${c.name} ${c.ok ? 'passed' : 'failed'}`).join(', ')} · `
          : ''}
        {t.runs} {t.runs === 1 ? 'run' : 'runs'}, {minutes(t.work_ms)} of work · started{' '}
        {formatDateTime(t.started_at)} · updated {formatDateTime(t.updated_at)}
      </p>
    </li>
  );
}
