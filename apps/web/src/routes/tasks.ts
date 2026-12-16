import { withTenant } from '@aiw/db';
import { listTasks, type Task } from '@aiw/engine';
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { requireMember, type AuthDeps } from '../auth';

const query = z.object({
  days: z.coerce
    .number()
    .int()
    .refine((d) => [7, 30, 90].includes(d), 'Choose 7, 30 or 90 days')
    .default(30),
  employee_id: z.uuid('Choose an AI employee from the list').optional(),
});

const iso = (d: Date | null) => (d ? new Date(d).toISOString() : null);

function taskDto(t: Task, ticketUrl: string | null) {
  return {
    key: t.key,
    employee: t.employee,
    issue_key: t.issue_key,
    ticket_url: ticketUrl,
    repo: t.repo,
    state: t.state,
    question: t.question,
    error: t.error,
    pull_request: t.pull_request
      ? {
          ...t.pull_request,
          opened_at: iso(t.pull_request.opened_at),
          closed_at: iso(t.pull_request.closed_at),
        }
      : null,
    pull_requests: t.pull_requests,
    checks: t.checks,
    runs: t.runs,
    work_ms: t.work_ms,
    started_at: iso(t.started_at),
    updated_at: iso(t.updated_at),
  };
}

/**
 * The Tasks page: tickets the organization's AI employees worked on and a scorecard of how
 * their work lands. Any member may read it (no message text is included).
 */
export function registerTaskRoutes(app: FastifyInstance, deps: AuthDeps): void {
  const { db } = deps;
  app.get('/v1/tasks', async (request) => {
    const { ctx } = await requireMember(request, db);
    const q = query.parse(request.query);
    const { tasks, scorecard } = await withTenant(db, ctx.orgId, (trx) =>
      listTasks(trx, { days: q.days, ...(q.employee_id ? { employeeId: q.employee_id } : {}) }),
    );
    // Ticket links from each employee's own tracker account.
    const sites = new Map<string, string | null>();
    const directory = deps.engine?.ticketDirectory;
    for (const id of new Set(tasks.map((t) => t.employee.id))) {
      const own = directory ? await directory.forEmployee(ctx.orgId, id).catch(() => null) : null;
      sites.set(id, own?.tracker.provider === 'jira' ? own.tracker.site : null);
    }
    request.log.info(
      { days: q.days, tasks: tasks.length, employee_id: q.employee_id ?? null },
      'tasks listed',
    );
    return {
      tasks: tasks.map((t) => {
        const site = sites.get(t.employee.id);
        return taskDto(
          t,
          site ? `https://${site}/browse/${encodeURIComponent(t.issue_key)}` : null,
        );
      }),
      scorecard,
    };
  });
}
