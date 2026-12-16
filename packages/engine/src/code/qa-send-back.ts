import { sql, withTenant, type QaReport } from '@aiw/db';
import type { Logger } from '@aiw/logger';
import type { Ticket, TicketPerson, TicketTransition, TicketWriter } from '../tickets/types';
import * as engineering from '../voice/engineering';
import { audit } from './notify';
import type { WorkDeps } from './work';

/** QA rounds on one pull request before it stops sending it back and asks for a decision. */
export const MAX_QA_ROUNDS = 3;

/** Statuses a failed ticket goes back to, best first. */
const BACK_TO = [/reopen/i, /in progress/i, /in dev/i, /development/i, /to ?do/i];

/** Where the ticket goes back to: the first workflow move matching BACK_TO, never "done". */
export function sendBackTransition(
  moves: TicketTransition[],
  current: string | null,
): TicketTransition | null {
  const open = moves.filter(
    (m) => !/done|closed|resolved|qa|test|review/i.test(m.to) && m.to !== current,
  );
  for (const re of BACK_TO) {
    const hit = open.find((m) => re.test(m.to) || re.test(m.name));
    if (hit) return hit;
  }
  return null;
}

/** The QA report, as the developer's work request: each problem with how to see it. */
export function fixRequest(input: { qa: string; report: QaReport }): string {
  const failed = input.report.cases.filter((c) => c.result === 'failed');
  const problems = failed.map((c, i) => {
    const bug = input.report.bugs.find((b) => b.test === c.test);
    return [
      `Problem ${i + 1}: ${bug ? `${bug.title} (${bug.severity})` : `${c.test} failed`}`,
      `Test: ${c.test}`,
      c.steps.length > 0 ? `Steps:\n${c.steps.map((s, n) => `${n + 1}. ${s}`).join('\n')}` : '',
      c.expected ? `Expected: ${c.expected}` : '',
      `Actual: ${bug?.actual || (c.error ?? 'the test failed').split('\n')[0]}`,
      c.error ? `Test output:\n${c.error.slice(0, 800)}` : '',
    ]
      .filter(Boolean)
      .join('\n');
  });
  return [
    `${input.qa}, the QA engineer, tested your pull request end to end and found ${failed.length === 1 ? 'a problem' : `${failed.length} problems`}. Fix each one:`,
    ...problems,
  ]
    .join('\n\n')
    .slice(0, 7500);
}

export interface SendBack {
  /** Appended to the result comment on the ticket. */
  line: string;
  /** For the conversation that asked. */
  update: string;
  /** @mentioned first on the ticket. */
  mention: TicketPerson[];
  /** The developer's fix run, when it's an AI employee. */
  followUps: string[];
}

/**
 * A failed QA run goes back to the developer: the ticket is assigned back and moved out of
 * QA, the developer @mentioned. An AI developer gets a fix run on its pull request (it then
 * asks for a retest when it pushes, see queueRetest). After MAX_QA_ROUNDS failed rounds on
 * the same pull request it stops and @mentions the product managers instead. Every step is
 * best effort: a refusal from the tracker is logged, never fails the QA run.
 */
export async function sendBack(
  deps: WorkDeps,
  input: {
    orgId: string;
    qaSessionId: string;
    qa: { id: string; name: string };
    key: string;
    repo: string;
    branch: string;
    report: QaReport;
    tracker: TicketWriter | null;
    canAct: boolean;
    ticket: Ticket;
    log: Logger;
  },
): Promise<SendBack> {
  const { log, tracker, key } = input;
  const round = await withTenant(deps.db, input.orgId, async (trx) => {
    const r = await sql<{ n: string }>`
      select count(*)::text as n from conversations.code_sessions
      where issue_key = ${key} and repo = ${input.repo} and status = 'done'
        and qa_report->>'verdict' = 'failed' and qa_report->'tested'->>'branch' = ${input.branch}
    `.execute(trx);
    return Number(r.rows[0]?.n ?? 1);
  });
  const me = tracker ? await tracker.me().catch(() => null) : null;

  // Too many rounds: stop, and ask the product managers (and the reporter) to decide.
  if (round >= MAX_QA_ROUNDS) {
    const pms = await withTenant(deps.db, input.orgId, (trx) =>
      trx
        .selectFrom('workforce.members')
        .select(['display_name', 'email'])
        .where('status', 'not in', ['terminated', 'removed'])
        .where('title', '~*', '\\m(product (manager|owner|lead)|pm)\\M')
        .limit(3)
        .execute(),
    ).catch(() => []);
    const mention: TicketPerson[] = [];
    for (const p of pms) {
      if (!p.email || !tracker) continue;
      const u = await tracker.findUser(p.email).catch(() => null);
      if (u && u.id !== me?.id) mention.push({ id: u.id, name: u.name });
    }
    if (input.ticket.reporter && input.ticket.reporter.id !== me?.id) {
      mention.push(input.ticket.reporter);
    }
    await audit(deps, input.orgId, input.qa.id, 'qa.escalated', {
      session_id: input.qaSessionId,
      key,
      rounds: round,
      mentioned: mention.map((m) => m.name),
    });
    log.warn({ key, rounds: round }, 'QA failed too many rounds: asked for a decision');
    return {
      line: engineering.qaEscalateLine({ rounds: round }),
      update: engineering.qaSentBackUpdate({ developer: null, ai: false, escalated: true }),
      mention,
      followUps: [],
    };
  }

  // The developer: the AI employee whose pull request this is, else the ticket's assignee.
  const pr = await withTenant(deps.db, input.orgId, (trx) =>
    trx
      .selectFrom('conversations.pull_requests as p')
      .innerJoin('workforce.members as m', 'm.id', 'p.employee_id')
      .select([
        'p.id',
        'p.employee_id',
        'p.session_id',
        'p.message_id',
        'p.host',
        'p.repo',
        'p.branch',
        'p.base_branch',
        'm.display_name',
        'm.email',
      ])
      .where('p.repo', '=', input.repo)
      .where('p.branch', '=', input.branch)
      .where('p.state', '=', 'open')
      .orderBy('p.created_at', 'desc')
      .executeTakeFirst(),
  ).catch(() => undefined);
  let developer: TicketPerson | null = null;
  let developerName: string | null = null;
  if (pr) {
    developerName = pr.display_name;
    const own = await withTenant(deps.db, input.orgId, (trx) =>
      trx
        .selectFrom('workforce.employee_tools')
        .select('account_id')
        .where('member_id', '=', pr.employee_id)
        .where('kind', '=', 'jira')
        .where('status', '=', 'connected')
        .executeTakeFirst(),
    ).catch(() => undefined);
    if (own?.account_id) developer = { id: own.account_id, name: pr.display_name };
    else if (pr.email && tracker) {
      const u = await tracker.findUser(pr.email).catch(() => null);
      if (u) developer = { id: u.id, name: u.name };
    }
  } else if (input.ticket.assignee && input.ticket.assignee.id !== me?.id) {
    developer = input.ticket.assignee;
    developerName = input.ticket.assignee.name;
  }

  // Assigned back and moved out of QA, when it may change tickets.
  let assigned = false;
  if (tracker && input.canAct && developer && developer.id !== me?.id) {
    try {
      if (input.ticket.assignee?.id !== developer.id) {
        await tracker.assign(key, developer.id);
      }
      assigned = true;
      const move = sendBackTransition(await tracker.transitions(key), input.ticket.status ?? null);
      if (move) await tracker.transition(key, move.id);
      log.info({ key, to: developer.name, status: move?.to ?? null }, 'ticket sent back');
    } catch (err) {
      log.warn({ err, key }, 'could not assign the ticket back to the developer');
    }
  }

  // An AI developer fixes it on its pull request; one fix run at a time.
  const followUps: string[] = [];
  if (pr) {
    const id = await withTenant(deps.db, input.orgId, async (trx) => {
      const pending = await trx
        .selectFrom('conversations.code_sessions')
        .select('id')
        .where('pull_request_id', '=', pr.id)
        .where('qa_for', 'is not', null)
        .where('status', 'in', ['queued', 'running'])
        .executeTakeFirst();
      if (pending) return null;
      const latest = await trx
        .selectFrom('conversations.code_sessions')
        .select(['id', 'agent'])
        .where((eb) => eb.or([eb('pull_request_id', '=', pr.id), eb('id', '=', pr.session_id)]))
        .orderBy('created_at', 'desc')
        .executeTakeFirst();
      const row = await trx
        .insertInto('conversations.code_sessions')
        .values({
          org_id: input.orgId,
          employee_id: pr.employee_id,
          message_id: pr.message_id,
          kind: 'change',
          host: pr.host,
          repo: pr.repo,
          agent: latest?.agent ?? 'codex',
          status: 'queued',
          issue_key: key,
          base_branch: pr.base_branch,
          work_branch: pr.branch,
          pull_request_id: pr.id,
          continues: latest?.id ?? null,
          qa_for: input.qaSessionId,
          request: fixRequest({ qa: input.qa.name, report: input.report }),
          created_at: new Date(),
          updated_at: new Date(),
        })
        .returning('id')
        .executeTakeFirstOrThrow();
      return row.id;
    }).catch((err: unknown) => {
      log.error({ err, key }, 'could not queue the fix for the developer');
      return null;
    });
    if (id) followUps.push(id);
  }
  await audit(deps, input.orgId, input.qa.id, 'qa.sent_back', {
    session_id: input.qaSessionId,
    key,
    round,
    developer: developerName,
    assigned,
    fix_session_id: followUps[0] ?? null,
  });
  return {
    line: engineering.qaSendBackLine({
      developer: developerName,
      ai: Boolean(pr),
      assigned,
      round,
      max: MAX_QA_ROUNDS,
    }),
    update: engineering.qaSentBackUpdate({
      developer: developerName,
      ai: Boolean(pr),
      escalated: false,
    }),
    mention: developer && developer.id !== me?.id ? [developer] : [],
    followUps,
  };
}

/**
 * After an AI developer pushed its fix for a QA report: the QA engineer tests it again. Returns
 * the new QA session, or null (nothing pushed, or the QA run is gone).
 */
export async function queueRetest(
  deps: Pick<WorkDeps, 'db' | 'logger'>,
  input: {
    orgId: string;
    qaSessionId: string;
    developer: string;
    key: string;
    commit: string;
    summary: string;
  },
): Promise<string | null> {
  return withTenant(deps.db, input.orgId, async (trx) => {
    const qa = await trx
      .selectFrom('conversations.code_sessions')
      .select(['employee_id', 'message_id', 'host', 'repo', 'agent', 'qa_report'])
      .where('id', '=', input.qaSessionId)
      .executeTakeFirst();
    if (!qa) return null;
    const problems = (qa.qa_report?.bugs ?? []).map((b) => `- ${b.title}: ${b.actual}`);
    const row = await trx
      .insertInto('conversations.code_sessions')
      .values({
        org_id: input.orgId,
        employee_id: qa.employee_id,
        message_id: qa.message_id,
        kind: 'change',
        host: qa.host,
        repo: qa.repo,
        agent: qa.agent,
        status: 'queued',
        issue_key: input.key,
        continues: input.qaSessionId,
        request: [
          `Test ${input.key} again: ${input.developer} pushed fixes (commit ${input.commit.slice(0, 7)}) for the problems in your last QA report. Check those first, then the rest of the ticket.`,
          problems.length > 0 ? `The problems you found:\n${problems.join('\n')}` : '',
          input.summary ? `What ${input.developer} says they changed:\n${input.summary}` : '',
        ]
          .filter(Boolean)
          .join('\n\n')
          .slice(0, 7500),
        created_at: new Date(),
        updated_at: new Date(),
      })
      .returning('id')
      .executeTakeFirstOrThrow();
    deps.logger.info(
      { key: input.key, qa_session_id: input.qaSessionId, retest: row.id },
      'fix pushed: QA retest queued',
    );
    return row.id;
  });
}
