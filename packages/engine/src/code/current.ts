import type { Tx } from '@aiw/db';

/** Most lines: the newest work first. */
const MAX_LINES = 10;

const stamp = (d: Date) => d.toISOString().slice(0, 16).replace('T', ' ');

/**
 * What an AI employee is working on now, one line each: ticket work queued, running or
 * waiting for an answer, and its open pull requests. Given to the model with each message,
 * so a request it already has (asked again here, or in another chat or an email) is
 * recognized as one it is doing, not started again.
 */
export async function currentWork(trx: Tx, employeeId: string): Promise<string[]> {
  const [sessions, prs] = await Promise.all([
    trx
      .selectFrom('conversations.code_sessions as s')
      .leftJoin('conversations.inbound_messages as m', 'm.id', 's.message_id')
      .select([
        's.issue_key',
        's.repo',
        's.status',
        's.question',
        's.pull_request_id',
        's.created_at',
        'm.sender_name',
        'm.sender_email',
      ])
      .where('s.employee_id', '=', employeeId)
      .where('s.kind', '=', 'change')
      .where('s.status', 'in', ['queued', 'running', 'waiting'])
      .orderBy('s.created_at', 'desc')
      .limit(MAX_LINES)
      .execute(),
    trx
      .selectFrom('conversations.pull_requests')
      .select(['issue_key', 'repo', 'url', 'created_at'])
      .where('employee_id', '=', employeeId)
      .where('state', '=', 'open')
      .orderBy('created_at', 'desc')
      .limit(MAX_LINES)
      .execute(),
  ]);
  const lines = sessions.map((s) => {
    const what = s.issue_key ?? 'work without a ticket';
    const who = s.sender_name ?? s.sender_email;
    const asked = `${who ? `asked by ${who}, ` : ''}since ${stamp(new Date(s.created_at))} UTC`;
    const state =
      s.status === 'running'
        ? 'working on it now'
        : s.status === 'waiting'
          ? `waiting for an answer to your question: "${(s.question ?? '').slice(0, 200)}"`
          : 'queued: you start it when your current work is done';
    const kind = s.pull_request_id ? 'an update to its pull request' : 'the ticket';
    return `${what} in ${s.repo} (${kind}): ${state}; ${asked}`;
  });
  for (const pr of prs) {
    lines.push(
      `${pr.issue_key ?? 'a change'} in ${pr.repo}: pull request open, in review (${pr.url})`,
    );
  }
  return lines.slice(0, MAX_LINES * 2);
}
