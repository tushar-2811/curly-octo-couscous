import 'server-only';
import { apiFetch } from './api';

export type TaskState =
  'working' | 'waiting' | 'in_review' | 'merged' | 'closed' | 'failed' | 'done';

export interface TaskRow {
  key: string;
  employee: { id: string; name: string };
  issue_key: string;
  ticket_url: string | null;
  repo: string;
  state: TaskState;
  question: string | null;
  error: string | null;
  pull_request: {
    number: string;
    url: string;
    state: 'open' | 'merged' | 'closed';
    revisions: number;
    /** Fixes for problems a QA engineer found. */
    qa_fixes: number;
    opened_at: string;
    closed_at: string | null;
  } | null;
  pull_requests: number;
  checks: { name: string; ok: boolean }[];
  runs: number;
  work_ms: number;
  started_at: string;
  updated_at: string;
}

export interface Scorecard {
  days: number;
  pull_requests: { opened: number; merged: number; closed: number; open: number };
  acceptance: number | null;
  revisions_per_merged: number | null;
  median_hours_to_merge: number | null;
  runs: { total: number; done: number; failed: number; asked: number };
  median_run_minutes: number | null;
  failures: { reason: string; count: number }[];
}

export interface TasksPage {
  tasks: TaskRow[];
  scorecard: Scorecard;
}

export const TASK_DAYS = [7, 30, 90] as const;

export function getTasks(days: number, employeeId?: string): Promise<TasksPage> {
  const qs = new URLSearchParams({ days: String(days) });
  if (employeeId) qs.set('employee_id', employeeId);
  return apiFetch<TasksPage>(`/v1/tasks?${qs.toString()}`);
}
