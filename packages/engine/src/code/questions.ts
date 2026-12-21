import { sql, withTenant, type Database, type InboundMessage, type Kysely } from '@aiw/db';
import type { Logger } from '@aiw/logger';
import { readSecret, recordChange, type SecretBox } from '@aiw/platform';
import type { Evidence } from '../answer';
import { CodeAgentError, type CodeAgent } from './agent';
import { BITBUCKET_GIT_USER } from './bitbucket';
import { SandboxError, type Sandbox } from './sandbox';

/**
 * Code questions: when a message needs code, the employee hands it to its coding agent in a
 * sandboxed checkout of one allowed repository, made with its own code host account. The
 * answer comes back as evidence for the reply. Guardrails: only allowed repositories, a time
 * limit per session, a daily limit per employee, read-only, every session recorded and
 * audited, and a retried message reuses its answer instead of asking again.
 */

export interface CodeDeps {
  db: Kysely<Database>;
  secrets: SecretBox;
  sandbox: Sandbox;
  agent: CodeAgent;
  logger: Logger;
  /** Most code sessions one employee may run in a day. */
  perDay: number;
  /** Time limit for one session (clone and agent). */
  timeoutMs: number;
}

export interface CodeAccount {
  toolId: string;
  host: 'bitbucket' | 'github';
  owner: string;
  /** Allowed repositories; empty: any the account can open (then one must be named). */
  repos: string[];
  /** The branch to read by default; null: each repository's main branch. */
  branch: string | null;
  token: string;
  /** The account's email (Bitbucket's API signs in with it). */
  email: string | null;
  /** Each set-up repository's own branch (else `branch`). */
  branches: Record<string, string>;
}

/** The employee's own code host account, from its connected tools. */
export async function codeAccountFor(
  deps: Pick<CodeDeps, 'db' | 'secrets'>,
  orgId: string,
  employeeId: string,
): Promise<CodeAccount | null> {
  return withTenant(deps.db, orgId, async (trx) => {
    const row = await trx
      .selectFrom('workforce.employee_tools as t')
      .innerJoin('workforce.integrations as i', 'i.id', 't.integration_id')
      .select(['t.id', 't.credential_ref', 't.account_email', 'i.settings'])
      .where('t.member_id', '=', employeeId)
      .where('t.kind', '=', 'git_host')
      .where('t.status', '=', 'connected')
      .orderBy('t.created_at', 'desc')
      .executeTakeFirst();
    if (!row?.credential_ref || !row.settings.owner) return null;
    const token = await readSecret(trx, deps.secrets, row.credential_ref);
    if (!token) return null;
    const setups = await trx
      .selectFrom('workforce.repo_setups')
      .select(['repo', 'branch'])
      .where('branch', 'is not', null)
      .execute();
    // Only the repositories this employee works in (not every one the organization has).
    const own = await trx
      .selectFrom('workforce.employee_repos')
      .select('repo')
      .where('member_id', '=', employeeId)
      .orderBy('repo')
      .execute();
    return {
      toolId: row.id,
      host: row.settings.host === 'github' ? 'github' : 'bitbucket',
      owner: row.settings.owner,
      repos: own.map((r) => r.repo),
      branch: row.settings.branch || null,
      token,
      email: row.account_email,
      branches: Object.fromEntries(setups.map((x) => [x.repo, x.branch!])),
    };
  });
}

/** Clone addresses: with the credential (used once), and without it (left behind). */
export function cloneUrls(account: CodeAccount, repo: string) {
  const site = account.host === 'github' ? 'github.com' : 'bitbucket.org';
  const user = account.host === 'github' ? 'x-access-token' : BITBUCKET_GIT_USER;
  const path = `${encodeURIComponent(account.owner)}/${encodeURIComponent(repo)}.git`;
  return {
    cloneUrl: `https://${user}:${encodeURIComponent(account.token)}@${site}/${path}`,
    publicUrl: `https://${site}/${path}`,
    secrets: [account.token, encodeURIComponent(account.token)],
  };
}

/**
 * Which repository a question is about: one the message names (by the classifier or in the
 * text), else the only allowed one. Null when it cannot tell, with what to ask.
 */
export function chooseRepo(
  account: Pick<CodeAccount, 'repos'>,
  hints: string[],
  text: string,
): { repo: string } | { ask: string } {
  const lower = text.toLowerCase();
  const named = account.repos.filter(
    (r) =>
      hints.some((h) => h.toLowerCase().split('/').at(-1) === r.toLowerCase()) ||
      new RegExp(
        `(^|[^\\w-])${r.toLowerCase().replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}($|[^\\w-])`,
      ).test(lower),
  );
  if (named.length > 0) return { repo: named[0]! };
  // It names a repository that isn't one of its own: never answer from a different one.
  const other = hints.map((h) => h.split('/').at(-1)).find((h) => h && /^[\w.-]{1,100}$/.test(h));
  if (other && account.repos.length > 0) {
    return {
      ask: `It is about ${other}, which is not one of your repositories (${account.repos.join(', ')}), so you can't read its code. If a listed colleague works on ${other}, ask them; otherwise say you don't have it.`,
    };
  }
  if (account.repos.length === 1) return { repo: account.repos[0]! };
  if (account.repos.length === 0) {
    const hint = hints[0]?.split('/').at(-1);
    if (hint && /^[A-Za-z0-9._-]{1,100}$/.test(hint)) return { repo: hint };
    return { ask: 'Ask which repository they mean.' };
  }
  return { ask: `Ask which repository they mean: ${account.repos.join(', ')}.` };
}

export interface CodeQuestionResult {
  evidence: Evidence | null;
  /** For the reply model. */
  notes: string[];
}

/** Ask the employee's coding agent about the code. Never throws: failures become notes. */
export async function answerCodeQuestion(
  deps: CodeDeps,
  input: {
    orgId: string;
    employee: { id: string; name: string };
    message: InboundMessage;
    question: string;
    repoHints: string[];
    /** Tickets the question is about: their branches (feature/PF-1) are read first. */
    ticketKeys?: string[];
    context: string;
  },
): Promise<CodeQuestionResult> {
  const log = deps.logger.child({ message_id: input.message.id, component: 'code' });
  try {
    const account = await codeAccountFor(deps, input.orgId, input.employee.id);
    if (!account) {
      return {
        evidence: null,
        notes: ['You cannot read code yet: no code host account is connected. Say so.'],
      };
    }
    const choice = chooseRepo(account, input.repoHints, input.question);
    if ('ask' in choice)
      return { evidence: null, notes: [`You did not look at the code: ${choice.ask}`] };
    const { repo } = choice;

    // Already answered on an earlier attempt: reuse it.
    const prior = await withTenant(deps.db, input.orgId, (trx) =>
      trx
        .selectFrom('conversations.code_sessions')
        .selectAll()
        .where('message_id', '=', input.message.id)
        .where('kind', '=', 'question')
        .where('repo', '=', repo)
        .executeTakeFirst(),
    );
    if (prior?.status === 'done' && prior.answer) {
      return {
        evidence: toEvidence(repo, prior.answer, prior.files, prior.confident, prior.branch),
        notes: [],
      };
    }
    const today = await withTenant(deps.db, input.orgId, (trx) =>
      trx
        .selectFrom('conversations.code_sessions')
        .select((eb) => eb.fn.countAll<string>().as('n'))
        .where('employee_id', '=', input.employee.id)
        .where('created_at', '>', sql<Date>`now() - interval '1 day'`)
        .executeTakeFirstOrThrow(),
    );
    if (Number(today.n) >= deps.perDay) {
      log.warn({ limit: deps.perDay }, 'daily code session limit reached');
      return {
        evidence: null,
        notes: [
          `You did not look at the code: you reached your limit of ${deps.perDay} code questions a day. Say so.`,
        ],
      };
    }

    const sessionId = await withTenant(deps.db, input.orgId, async (trx) => {
      const row = await trx
        .insertInto('conversations.code_sessions')
        .values({
          org_id: input.orgId,
          employee_id: input.employee.id,
          message_id: input.message.id,
          kind: 'question',
          host: account.host,
          repo,
          agent: deps.agent.name,
          status: 'running',
          created_at: new Date(),
          updated_at: new Date(),
        })
        .onConflict((oc) =>
          oc
            .columns(['message_id', 'kind', 'repo'])
            // The unique index leaves out pull request revisions and sessions that continue another.
            .where('pull_request_id', 'is', null)
            .where('continues', 'is', null)
            .doUpdateSet({
              status: 'running',
              error: null,
              updated_at: new Date(),
            }),
        )
        .returning('id')
        .executeTakeFirstOrThrow();
      return row.id;
    });

    const started = performance.now();
    const deadline = Date.now() + deps.timeoutMs;
    const urls = cloneUrls(account, repo);
    let checkout;
    try {
      // A ticket's own branch first: the branch work on it is changing (its open pull request,
      // or work not yet pushed for review), then the usual names, then the default branch.
      const keys = input.ticketKeys ?? [];
      const working =
        keys.length > 0
          ? await withTenant(deps.db, input.orgId, (trx) =>
              trx
                .selectFrom('conversations.code_sessions')
                .select('work_branch')
                .where('repo', '=', repo)
                .where('issue_key', 'in', keys)
                .where('work_branch', 'is not', null)
                .where('kind', '=', 'change')
                .orderBy('created_at', 'desc')
                .limit(5)
                .execute(),
            ).catch((err: unknown) => {
              log.warn({ err }, 'could not look up the ticket work branches');
              return [];
            })
          : [];
      const branches = [
        ...new Set([
          ...working.map((w) => w.work_branch!),
          ...keys.flatMap((k) => [`feature/${k}`, k, `bugfix/${k}`]),
        ]),
        ...(account.branches[repo] ? [account.branches[repo]] : []),
        ...(account.branch ? [account.branch] : []),
      ];
      checkout = await deps.sandbox.checkout({
        ...urls,
        branches,
        timeoutMs: Math.min(120_000, deps.timeoutMs),
      });
      const answer = await deps.agent.ask({
        workdir: checkout.dir,
        home: checkout.home,
        repo: `${account.owner}/${repo}${checkout.branch ? ` (branch ${checkout.branch})` : ''}`,
        question: input.question,
        context: input.context,
        timeoutMs: Math.max(10_000, deadline - Date.now()),
      });
      const duration = Math.round(performance.now() - started);
      await withTenant(deps.db, input.orgId, async (trx) => {
        await trx
          .updateTable('conversations.code_sessions')
          .set({
            status: 'done',
            commit_sha: checkout!.commit,
            branch: checkout!.branch,
            model: answer.model,
            answer: answer.answer,
            files: JSON.stringify(answer.files),
            confident: answer.confident,
            input_tokens: answer.usage?.input ?? null,
            output_tokens: answer.usage?.output ?? null,
            duration_ms: duration,
            updated_at: new Date(),
          })
          .where('id', '=', sessionId)
          .execute();
        await recordChange(
          trx,
          { orgId: input.orgId, actorMemberId: input.employee.id, requestId: null },
          {
            action: 'code.asked',
            resourceType: 'member',
            resourceId: input.employee.id,
            details: {
              session_id: sessionId,
              repo: `${account.owner}/${repo}`,
              agent: deps.agent.name,
              files: answer.files.map((f) => f.path).slice(0, 20),
              message_id: input.message.id,
            },
          },
        );
      });
      log.info(
        {
          repo,
          agent: deps.agent.name,
          commit: checkout.commit,
          branch: checkout.branch,
          files: answer.files.length,
          confident: answer.confident,
          input_tokens: answer.usage?.input ?? null,
          output_tokens: answer.usage?.output ?? null,
          duration_ms: duration,
        },
        'code question answered',
      );
      return {
        evidence: toEvidence(repo, answer.answer, answer.files, answer.confident, checkout.branch),
        notes: [],
      };
    } catch (err) {
      const code =
        err instanceof CodeAgentError || err instanceof SandboxError ? err.code : 'unknown';
      const message = err instanceof Error ? err.message : String(err);
      log.error({ err, code, repo }, 'code question failed');
      await withTenant(deps.db, input.orgId, (trx) =>
        trx
          .updateTable('conversations.code_sessions')
          .set({
            status: 'failed',
            error: message.slice(0, 2000),
            duration_ms: Math.round(performance.now() - started),
            updated_at: new Date(),
          })
          .where('id', '=', sessionId)
          .execute(),
      ).catch(() => undefined);
      return {
        evidence: null,
        notes: [
          code === 'timeout'
            ? 'Looking through the code took too long, so you have no answer from it. Say so and offer to try again.'
            : 'You could not look at the code just now (the coding agent failed). Say so plainly.',
        ],
      };
    } finally {
      await checkout
        ?.cleanup()
        .catch((err: unknown) => log.warn({ err }, 'could not delete a code checkout'));
    }
  } catch (err) {
    log.error({ err }, 'code question could not start');
    return { evidence: null, notes: ['You could not look at the code just now. Say so plainly.'] };
  }
}

function toEvidence(
  repo: string,
  answer: string,
  files: { path: string; why: string }[],
  confident: boolean | null,
  branch: string | null,
): Evidence {
  const list = files.map((f) => `- ${f.path}: ${f.why}`).join('\n');
  return {
    id: repo,
    source: 'code',
    kind: branch ? `${repo} (branch ${branch})` : repo,
    content: `${confident === false ? '(Not certain) ' : ''}${answer}${list ? `\nFiles:\n${list}` : ''}`,
    occurred_at: null,
    label: `${repo}: ${files[0]?.path ?? 'code'}`,
  };
}
