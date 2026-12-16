import { asApp, sql, withTenant, type Database, type Kysely, type Tx } from '@aiw/db';
import type { Logger } from '@aiw/logger';
import { recordChange, type SecretBox } from '@aiw/platform';
import { codeAccountFor, type CodeAccount } from './questions';
import type { CodeHostClient, PullRequestComment } from './types';

/**
 * Review comments on an AI employee's pull requests. The worker checks each open pull request
 * it opened every minute or so. New comments from people (not its own) are collected; once
 * nobody has commented for a while (a reviewer often leaves several), a revision session is
 * queued: it checks out the pull request's branch, the coding agent addresses the comments,
 * the checks run, and the employee pushes to the same branch and replies on the pull request.
 *
 * Guardrails, all automatic: one revision at a time per pull request, a limit of revisions per
 * pull request (then it says so on the pull request and stops), and a merged or closed pull
 * request is no longer watched.
 */

export interface ReviewDeps {
  db: Kysely<Database>;
  secrets: SecretBox;
  logger: Logger;
  /** How long reviewers must be quiet before the comments are addressed. */
  quietMs: number;
  /** Most revisions for one pull request. */
  maxRevisions: number;
  /** Builds the code host client; tests pass a fake. */
  codeHost: (account: CodeAccount) => CodeHostClient;
}

/** Remember a pull request the employee opened, so its review comments are watched. */
export async function recordPullRequest(
  trx: Tx,
  input: {
    orgId: string;
    employeeId: string;
    sessionId: string;
    messageId: string;
    host: string;
    repo: string;
    number: string;
    url: string;
    issueKey: string | null;
    branch: string;
    baseBranch: string;
  },
): Promise<string> {
  const existing = await trx
    .selectFrom('conversations.pull_requests')
    .select('id')
    .where('host', '=', input.host)
    .where('repo', '=', input.repo)
    .where('number', '=', input.number)
    .executeTakeFirst();
  if (existing) return existing.id;
  const row = await trx
    .insertInto('conversations.pull_requests')
    .values({
      org_id: input.orgId,
      employee_id: input.employeeId,
      session_id: input.sessionId,
      message_id: input.messageId,
      host: input.host,
      repo: input.repo,
      number: input.number,
      url: input.url,
      issue_key: input.issueKey,
      branch: input.branch,
      base_branch: input.baseBranch,
      seen_ids: '[]',
    })
    .returning('id')
    .executeTakeFirstOrThrow();
  return row.id;
}

/** Open pull requests across organizations, least recently checked first. */
export async function openPullRequests(
  db: Kysely<Database>,
  max: number,
): Promise<{ org_id: string; id: string }[]> {
  return asApp(db, async (trx) => {
    const r = await sql<{ org_id: string; id: string }>`
      select org_id, id from app.open_pull_requests(${max})
    `.execute(trx);
    return r.rows;
  });
}

export type ReviewCheck =
  | { action: 'none'; why: string }
  | { action: 'closed'; state: 'merged' | 'closed' }
  | { action: 'revise'; sessionId: string; comments: number };

/** Words that ask for nothing: an approval or thanks does not start a revision. */
const NOTHING_ASKED =
  /^\s*(lgtm|looks good( to me)?|approved?|ship it|nice( work)?|great( work)?|thanks?( you)?|thx|👍|✅|🚀)[\s.!]*$/i;

/**
 * Every comment the employee leaves on a pull request ends with this signature. Its own
 * comments are told apart by it, not by the account: people sometimes review with the same
 * account the employee pushes with.
 */
export const replySignature = (employee: string) => `_${employee} (AI employee)_`;
const OWN_REPLY = /_[^_\n]{1,100} \(AI employee\)_\s*$/;
export const isOwnReply = (body: string) => OWN_REPLY.test(body);

/**
 * Check one open pull request: its state, then new comments. Queues a revision session when
 * there are comments to address and reviewers have gone quiet. Never throws for a code host
 * failure: it is recorded on the pull request and the next check tries again.
 */
export async function checkPullRequest(
  deps: ReviewDeps,
  input: { orgId: string; pullRequestId: string; now?: Date },
): Promise<ReviewCheck> {
  const now = input.now ?? new Date();
  const log = deps.logger.child({ pull_request_id: input.pullRequestId, component: 'reviews' });
  const pr = await withTenant(deps.db, input.orgId, (trx) =>
    trx
      .selectFrom('conversations.pull_requests')
      .selectAll()
      .where('id', '=', input.pullRequestId)
      .executeTakeFirst(),
  );
  if (!pr || pr.state !== 'open') return { action: 'none', why: 'not open' };
  const note = (values: { error?: string | null; state?: 'merged' | 'closed' }) =>
    withTenant(deps.db, input.orgId, (trx) =>
      trx
        .updateTable('conversations.pull_requests')
        .set({
          ...values,
          ...(values.state ? { closed_at: now } : {}),
          checked_at: now,
          updated_at: now,
        })
        .where('id', '=', pr.id)
        .execute(),
    );

  const employeeName = await withTenant(deps.db, input.orgId, (trx) =>
    trx
      .selectFrom('workforce.members')
      .select('display_name')
      .where('id', '=', pr.employee_id)
      .executeTakeFirst(),
  ).then((m) => m?.display_name ?? 'AI employee');
  const account = await codeAccountFor(deps, input.orgId, pr.employee_id);
  if (!account || account.host !== pr.host) {
    await note({ error: 'the code host account is no longer connected' });
    return { action: 'none', why: 'no account' };
  }
  const host = deps.codeHost(account);
  let comments: PullRequestComment[];
  try {
    const state = await host.pullRequestState(account.owner, pr.repo, pr.number);
    if (state === null) {
      await note({ error: 'the pull request could not be found' });
      return { action: 'none', why: 'not found' };
    }
    if (state !== 'open') {
      await note({ state, error: null });
      await audit(deps, input.orgId, pr.employee_id, `code.pr_${state}`, {
        pull_request: pr.url,
        key: pr.issue_key,
        revisions: pr.revisions,
      });
      log.info({ pr: pr.url, state }, 'pull request no longer open; stopped watching it');
      return { action: 'closed', state };
    }
    // A minute of overlap: comments are matched by id, so none is read twice.
    comments = await host.pullRequestComments(
      account.owner,
      pr.repo,
      pr.number,
      new Date(pr.seen_until.getTime() - 60_000),
    );
  } catch (err) {
    log.warn({ err, pr: pr.url }, 'could not read the pull request');
    await note({ error: err instanceof Error ? err.message.slice(0, 500) : 'unknown error' });
    return { action: 'none', why: 'host error' };
  }

  const seen = new Set(pr.seen_ids);
  const fresh = comments.filter(
    (c) => !seen.has(c.id) && !isOwnReply(c.body) && c.body.trim() !== '',
  );
  // Bots (deploy previews, CI, coverage) never ask for changes: read, and left alone.
  const asks = fresh.filter(
    (c) => !c.bot && (c.review === 'changes_requested' || !NOTHING_ASKED.test(c.body)),
  );
  if (asks.length === 0) {
    // Approvals and thanks are read, and need nothing.
    if (fresh.length > 0) await markSeen(deps, input.orgId, pr.id, pr.seen_ids, fresh, now, false);
    else await note({ error: null });
    return { action: 'none', why: 'nothing new' };
  }
  const newest = Math.max(...asks.map((c) => new Date(c.createdAt).getTime()));
  if (now.getTime() - newest < deps.quietMs) {
    await note({ error: null });
    return { action: 'none', why: 'reviewers still commenting' };
  }

  return withTenant(deps.db, input.orgId, async (trx): Promise<ReviewCheck> => {
    // One revision at a time: comments made meanwhile wait for the next one.
    const sessions = await trx
      .selectFrom('conversations.code_sessions')
      .select(['id', 'status', 'question', 'request', 'agent'])
      .where((eb) => eb.or([eb('pull_request_id', '=', pr.id), eb('id', '=', pr.session_id)]))
      .orderBy('created_at', 'desc')
      .execute();
    if (sessions.some((s) => s.status === 'queued' || s.status === 'running')) {
      return { action: 'none', why: 'a revision is running' };
    }
    if (pr.revisions >= deps.maxRevisions) {
      await markSeen(deps, input.orgId, pr.id, pr.seen_ids, fresh, now, false, trx);
      log.warn({ pr: pr.url, revisions: pr.revisions }, 'revision limit reached');
      await host
        .commentOnPullRequest(
          account.owner,
          pr.repo,
          pr.number,
          `${asks
            .map((c) => c.mention)
            .filter(unique)
            .join(
              ' ',
            )} I have made ${pr.revisions} rounds of changes on this pull request, which is my limit for one pull request. Please make the remaining changes yourselves, or ask me for them in a new ticket.\n\n${replySignature(employeeName)}`,
        )
        .catch((err: unknown) => log.warn({ err }, 'could not post the limit note'));
      return { action: 'none', why: 'revision limit' };
    }
    const latest = sessions[0]!;
    // A question it asked on the pull request is answered by these comments.
    const waiting = latest.status === 'waiting' ? latest : null;
    const created = await trx
      .insertInto('conversations.code_sessions')
      .values({
        org_id: input.orgId,
        employee_id: pr.employee_id,
        message_id: pr.message_id,
        kind: 'change',
        host: pr.host,
        repo: pr.repo,
        agent: latest.agent,
        status: 'queued',
        issue_key: pr.issue_key,
        base_branch: pr.base_branch,
        work_branch: pr.branch,
        pull_request_id: pr.id,
        continues: latest.id,
        request: [
          waiting?.question ? `You asked on the pull request: ${waiting.question}` : '',
          reviewText(asks),
        ]
          .filter(Boolean)
          .join('\n\n')
          .slice(0, 8000),
        created_at: now,
        updated_at: now,
      })
      .returning('id')
      .executeTakeFirstOrThrow();
    if (waiting) {
      await trx
        .updateTable('conversations.code_sessions')
        .set({ status: 'resumed', continued_by: created.id, updated_at: now })
        .where('id', '=', waiting.id)
        .where('status', '=', 'waiting')
        .execute();
    }
    await markSeen(deps, input.orgId, pr.id, pr.seen_ids, fresh, now, true, trx);
    log.info(
      { pr: pr.url, session_id: created.id, comments: asks.length, revision: pr.revisions + 1 },
      'review comments to address; revision queued',
    );
    return { action: 'revise', sessionId: created.id, comments: asks.length };
  });
}

const unique = <T>(v: T, i: number, all: T[]) => all.indexOf(v) === i;

async function markSeen(
  deps: Pick<ReviewDeps, 'db'>,
  orgId: string,
  id: string,
  before: string[],
  comments: PullRequestComment[],
  now: Date,
  revision: boolean,
  trx?: Tx,
) {
  const until = comments.reduce((t, c) => Math.max(t, new Date(c.createdAt).getTime()), 0);
  const ids = [...before, ...comments.map((c) => c.id)].slice(-500);
  const apply = (t: Tx) =>
    t
      .updateTable('conversations.pull_requests')
      .set((eb) => ({
        seen_ids: JSON.stringify(ids),
        seen_until: sql<Date>`greatest(seen_until, ${new Date(until)})`,
        revisions: revision ? eb('revisions', '+', 1) : eb.ref('revisions'),
        checked_at: now,
        error: null,
        updated_at: now,
      }))
      .where('id', '=', id)
      .execute();
  if (trx) await apply(trx);
  else await withTenant(deps.db, orgId, apply);
}

/** The comments for the coding agent, each with who wrote it and where. */
export function reviewText(comments: PullRequestComment[]): string {
  return [
    'Review comments on your pull request:',
    ...comments.map((c) => {
      const where = c.path ? ` file="${c.path}"${c.line ? ` line="${c.line}"` : ''}` : '';
      const kind = c.review === 'changes_requested' ? ' review="changes requested"' : '';
      return `<comment author="${c.author}"${where}${kind}>\n${c.body.slice(0, 2000)}\n</comment>`;
    }),
  ].join('\n\n');
}

async function audit(
  deps: Pick<ReviewDeps, 'db' | 'logger'>,
  orgId: string,
  employeeId: string,
  action: string,
  details: Record<string, unknown>,
) {
  await withTenant(deps.db, orgId, (trx) =>
    recordChange(
      trx,
      { orgId, actorMemberId: employeeId, requestId: null },
      { action, resourceType: 'member', resourceId: employeeId, details },
    ),
  ).catch((err: unknown) => deps.logger.error({ err, action }, 'could not audit a pull request'));
}
