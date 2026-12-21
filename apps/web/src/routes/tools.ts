import {
  withTenant,
  type EmployeeTool,
  type Integration,
  type IntegrationSettings,
  type Member,
} from '@aiw/db';
import { deleteSecret, readSecret, storeSecret } from '@aiw/platform';
import {
  AVAILABLE_TOOLS,
  connectTool,
  disconnectTool,
  getIntegration,
  listIntegrations,
  CODE_HOSTS,
  codeHostUrl,
  normalizeBranch,
  normalizeCodeOwner,
  normalizeProjects,
  normalizeRepos,
  normalizeSiteUrl,
  noteToolCheck,
  saveIntegration,
  updateTool,
} from '@aiw/workforce';
import type { FastifyBaseLogger, FastifyInstance } from 'fastify';
import { z } from 'zod';
import { requireMember, type AuthDeps, type ToolDeps } from '../auth';
import { AppError } from '../errors';

/**
 * Tools (integrations). The organization connects a tool once: where it is and which
 * projects AI employees may use. Each AI employee then connects its own account on it during
 * onboarding (email and API token), which is checked against the tool before it is stored,
 * encrypted. The account can be checked again, changed or disconnected later.
 */

const kindParam = z.object({ kind: z.enum(AVAILABLE_TOOLS as unknown as [string, ...string[]]) });
const toolParams = kindParam.extend({ id: z.uuid('Not a valid id') });

/** For people: "Jira", "GitHub". */
const TOOL_NAMES: Record<string, string> = {
  jira: 'Jira',
  git_host: 'Bitbucket or GitHub',
  figma: 'Figma',
};

/** Figma has one address and nothing to choose for the organization. */
const FIGMA_URL = 'https://www.figma.com';
const HOST_NAMES: Record<string, string> = { bitbucket: 'Bitbucket', github: 'GitHub' };
const toolName = (kind: string, host?: string) =>
  (host && HOST_NAMES[host]) || TOOL_NAMES[kind] || kind;

/** Jira: where it is and which projects. */
const ticketTrackerBody = z.object({
  base_url: z.string().trim().min(1, 'Enter the site address').max(500),
  projects: z.array(z.string().trim().max(20)).max(50).default([]),
});

/** Bitbucket or GitHub: which host, whose repositories and which ones. */
const codeHostBody = z.object({
  host: z.enum(CODE_HOSTS).default('bitbucket'),
  owner: z.string().trim().min(1, 'Enter the workspace or organization').max(200),
  /** Left out: unchanged (repositories are picked from the list once an account is connected). */
  repos: z.array(z.string().trim().max(200)).max(100).optional(),
  /** The branch to read by default; empty: each repository's main branch. */
  branch: z.string().trim().max(250).optional(),
});

const connectBody = z.object({
  /** The account's email (Jira signs in with it; GitHub tokens need none). */
  account_email: z.email('Enter the email of its account').max(254).optional(),
  api_token: z.string().trim().min(10, 'Paste the API token').max(2000),
  can_act: z.boolean().default(true),
  answer_comments: z.boolean().default(false),
});

const updateBody = z
  .object({ can_act: z.boolean().optional(), answer_comments: z.boolean().optional() })
  .refine((b) => b.can_act !== undefined || b.answer_comments !== undefined, 'Nothing to change');

export function integrationDto(i: Integration) {
  return {
    id: i.id,
    kind: i.kind,
    base_url: i.base_url,
    site: new URL(i.base_url).host,
    projects: i.settings.projects ?? [],
    host: i.settings.host ?? null,
    owner: i.settings.owner ?? null,
    branch: i.settings.branch ?? null,
    repos: i.settings.repos ?? [],
    updated_at: new Date(i.updated_at).toISOString(),
  };
}

export function toolDto(t: EmployeeTool) {
  return {
    id: t.id,
    kind: t.kind,
    status: t.status,
    account_name: t.account_name,
    account_email: t.account_email,
    can_act: t.can_act,
    answer_comments: t.answer_comments,
    last_verified_at: t.last_verified_at ? new Date(t.last_verified_at).toISOString() : null,
    last_error: t.last_error,
    connected_at: new Date(t.created_at).toISOString(),
  };
}

function requireTools(deps: AuthDeps): ToolDeps {
  if (!deps.tools) {
    throw new AppError(
      503,
      'tools_not_configured',
      'Tools cannot be connected yet',
      'Set TOKEN_ENCRYPTION_KEY so credentials can be stored encrypted.',
    );
  }
  return deps.tools;
}

function requireAdminActor(member: Member): void {
  if (member.type !== 'human' || member.person_role !== 'admin') {
    throw new AppError(403, 'forbidden', 'Only organization admins can connect tools');
  }
}

/** A tool refusing an account, as a problem the form can show next to its fields. */
function toolProblem(kind: string, err: unknown, log: FastifyBaseLogger, host?: string): AppError {
  const name = toolName(kind, host);
  const code = (err as { code?: unknown } | null)?.code;
  log.warn({ err, code, kind }, 'checking the tool account failed');
  if (code === 'auth') {
    return new AppError(422, 'tool_auth', 'The account was not accepted', undefined, {
      errors: [
        {
          path: 'api_token',
          message:
            host === 'bitbucket'
              ? 'Bitbucket did not accept this email and API token. Use the email of the Atlassian account that created the token, and create it with "Create API token with scopes", choosing Bitbucket.'
              : kind === 'jira'
                ? `${name} did not accept this email and API token`
                : `${name} did not accept this token`,
        },
      ],
    });
  }
  if (code === 'forbidden') {
    return new AppError(
      422,
      'tool_forbidden',
      `The account may not use ${name}`,
      err instanceof Error ? err.message : undefined,
    );
  }
  if (code === 'not_found' || code === 'bad_request') {
    return new AppError(422, 'tool_not_found', `${name} was not found at this address`, undefined, {
      errors: [
        {
          path: kind === 'jira' ? 'base_url' : kind === 'figma' ? 'api_token' : 'owner',
          message: kind === 'figma' ? 'Check the token' : 'Check the address',
        },
      ],
    });
  }
  return new AppError(
    502,
    'tool_unavailable',
    `${name} could not be reached`,
    'Try again in a moment.',
  );
}

export function registerToolRoutes(app: FastifyInstance, deps: AuthDeps): void {
  app.get('/v1/integrations', async (request) => {
    const { ctx } = await requireMember(request, deps.db);
    const rows = await withTenant(deps.db, ctx.orgId, listIntegrations);
    return {
      integrations: rows.map(integrationDto),
      available: AVAILABLE_TOOLS,
      configured: Boolean(deps.tools),
    };
  });

  /** Connect a tool for the organization, or change its address or projects (admins). */
  app.put('/v1/integrations/:kind', async (request) => {
    const { member, ctx } = await requireMember(request, deps.db);
    const { kind } = kindParam.parse(request.params);
    const row = await withTenant(deps.db, ctx.orgId, async (trx) => {
      if (kind === 'figma') {
        return saveIntegration(trx, ctx, member, { kind, baseUrl: FIGMA_URL, settings: {} });
      }
      if (kind !== 'git_host') {
        const body = ticketTrackerBody.parse(request.body);
        const baseUrl = normalizeSiteUrl(body.base_url);
        const settings: IntegrationSettings = { projects: normalizeProjects(body.projects) };
        return saveIntegration(trx, ctx, member, { kind, baseUrl, settings });
      }
      const body = codeHostBody.parse(request.body);
      const owner = normalizeCodeOwner(body.host, body.owner);
      const branch = normalizeBranch(body.branch);
      const before = await getIntegration(trx, kind);
      // A different workspace starts again: its repositories are picked anew.
      const sameOwner = before?.settings.owner === owner && before.settings.host === body.host;
      const repos = body.repos
        ? normalizeRepos(body.host, owner, body.repos)
        : sameOwner
          ? (before?.settings.repos ?? [])
          : [];
      const saved = await saveIntegration(trx, ctx, member, {
        kind,
        baseUrl: codeHostUrl(body.host),
        settings: { host: body.host, owner, repos, ...(branch ? { branch } : {}) },
      });
      // Another platform or workspace: accounts and repository setups for the old one go,
      // with their stored tokens and keys.
      if (before && !sameOwner) {
        const accounts = await trx
          .selectFrom('workforce.employee_tools')
          .select('member_id')
          .where('kind', '=', kind)
          .where('status', '<>', 'disconnected')
          .execute();
        for (const a of accounts) {
          const { credentialRef } = await disconnectTool(trx, ctx, member, {
            memberId: a.member_id,
            kind,
          });
          if (credentialRef) await deleteSecret(trx, credentialRef);
        }
        const setups = await trx.selectFrom('workforce.repo_setups').selectAll().execute();
        for (const x of setups) for (const k of x.secrets) await deleteSecret(trx, k.ref);
        await trx.deleteFrom('workforce.repo_setups').execute();
        await trx.deleteFrom('workforce.employee_repos').execute();
        request.log.info(
          { accounts: accounts.length, setups: setups.length, host: body.host },
          'code host changed: old accounts and repository setups removed',
        );
      }
      return saved;
    });
    const baseUrl = row.base_url;
    const settings = row.settings;
    request.log.info({ kind, site: new URL(baseUrl).host, settings }, 'integration saved');
    return { integration: integrationDto(row) };
  });

  /** Connect an AI employee's own account on a tool, after checking it works. */
  app.post('/v1/employees/:id/tools/:kind', async (request, reply) => {
    const { member, ctx } = await requireMember(request, deps.db);
    requireAdminActor(member);
    const tools = requireTools(deps);
    const { id, kind } = toolParams.parse(request.params);
    const body = connectBody.parse(request.body);
    const integration = await withTenant(deps.db, ctx.orgId, (trx) => getIntegration(trx, kind));
    if (!integration) {
      throw new AppError(
        409,
        'integration_missing',
        `Set up ${toolName(kind)} for the organization first`,
      );
    }
    // Atlassian tools (Jira, Bitbucket) sign in with the account's email and an API token.
    const atlassian = kind === 'jira' || integration.settings.host === 'bitbucket';
    if (atlassian && !body.account_email) {
      throw new AppError(422, 'validation_failed', 'Enter the email of its account', undefined, {
        errors: [{ path: 'account_email', message: 'Enter the email of its Atlassian account' }],
      });
    }
    const started = performance.now();
    let checked;
    try {
      checked = await tools.verify({
        kind,
        baseUrl: integration.base_url,
        settings: integration.settings,
        email: body.account_email ?? null,
        secret: body.api_token,
      });
    } catch (err) {
      throw toolProblem(kind, err, request.log, integration.settings.host);
    }
    if (checked.missing.length > 0) {
      const what = kind === 'git_host' ? 'repository' : 'project';
      throw new AppError(
        422,
        'tool_projects',
        `This account cannot open every allowed ${what}`,
        `Give it access to ${checked.missing.join(', ')} in ${toolName(kind, integration.settings.host)}, or change the allowed ${what === 'repository' ? 'repositories' : 'projects'}.`,
      );
    }
    const { tool, replaced } = await withTenant(deps.db, ctx.orgId, async (trx) => {
      const ref = await storeSecret(trx, tools.secrets, ctx.orgId, `tool:${kind}`, body.api_token);
      const out = await connectTool(trx, ctx, member, {
        memberId: id,
        integration,
        account: { ...checked.account, email: checked.account.email ?? body.account_email ?? null },
        credentialRef: ref,
        canAct: body.can_act,
        // Only ticket trackers have comments to answer.
        answerComments: kind === 'jira' ? body.answer_comments : false,
      });
      if (out.replacedCredentialRef) await deleteSecret(trx, out.replacedCredentialRef);
      return { tool: out.tool, replaced: Boolean(out.replacedCredentialRef) };
    });
    request.log.info(
      {
        employee_id: id,
        kind,
        tool_id: tool.id,
        account: tool.account_name,
        replaced,
        check_ms: Math.round(performance.now() - started),
      },
      'employee tool connected',
    );
    return reply.status(201).send({ tool: toolDto(tool) });
  });

  /** Check that a connected account still works, and record the result. */
  app.post('/v1/employees/:id/tools/:kind/check', async (request) => {
    const { member, ctx } = await requireMember(request, deps.db);
    requireAdminActor(member);
    const tools = requireTools(deps);
    const { id, kind } = toolParams.parse(request.params);
    const found = await withTenant(deps.db, ctx.orgId, async (trx) => {
      const tool = await trx
        .selectFrom('workforce.employee_tools')
        .selectAll()
        .where('member_id', '=', id)
        .where('kind', '=', kind)
        .where('status', '<>', 'disconnected')
        .executeTakeFirst();
      if (!tool?.credential_ref) return null;
      const integration = await getIntegration(trx, kind);
      const secret = await readSecret(trx, tools.secrets, tool.credential_ref);
      return integration && secret
        ? { tool, integration, secret, email: tool.account_email }
        : null;
    });
    if (!found) throw new AppError(404, 'not_found', 'This tool is not connected');
    let result: { ok: true } | { ok: false; error: string };
    try {
      const checked = await tools.verify({
        kind,
        baseUrl: found.integration.base_url,
        settings: found.integration.settings,
        email: found.email,
        secret: found.secret,
      });
      result =
        checked.missing.length > 0
          ? { ok: false, error: `It cannot open ${checked.missing.join(', ')} any more` }
          : { ok: true };
    } catch (err) {
      const code = (err as { code?: unknown } | null)?.code;
      if (code === 'unavailable' || code === 'timeout' || code === 'rate_limited') {
        throw toolProblem(kind, err, request.log, found.integration.settings.host);
      }
      result = {
        ok: false,
        error:
          code === 'auth'
            ? `${toolName(kind, found.integration.settings.host)} no longer accepts its token`
            : `${toolName(kind, found.integration.settings.host)} refused it (${String(code ?? 'unknown')})`,
      };
    }
    const tool = await withTenant(deps.db, ctx.orgId, async (trx) => {
      await noteToolCheck(trx, found.tool.id, result);
      return trx
        .selectFrom('workforce.employee_tools')
        .selectAll()
        .where('id', '=', found.tool.id)
        .executeTakeFirstOrThrow();
    });
    request.log[result.ok ? 'info' : 'warn'](
      { employee_id: id, kind, ok: result.ok },
      'employee tool checked',
    );
    return { tool: toolDto(tool) };
  });

  app.patch('/v1/employees/:id/tools/:kind', async (request) => {
    const { member, ctx } = await requireMember(request, deps.db);
    const { id, kind } = toolParams.parse(request.params);
    const body = updateBody.parse(request.body);
    const tool = await withTenant(deps.db, ctx.orgId, (trx) =>
      updateTool(trx, ctx, member, {
        memberId: id,
        kind,
        ...(body.can_act !== undefined ? { canAct: body.can_act } : {}),
        ...(body.answer_comments !== undefined ? { answerComments: body.answer_comments } : {}),
      }),
    );
    request.log.info({ employee_id: id, kind, ...body }, 'employee tool updated');
    return { tool: toolDto(tool) };
  });

  /** An AI employee's ticket work: what it is doing and has done, newest first. */
  app.get('/v1/employees/:id/work', async (request) => {
    const { ctx } = await requireMember(request, deps.db);
    const { id } = z.object({ id: z.uuid() }).parse(request.params);
    const rows = await withTenant(deps.db, ctx.orgId, (trx) =>
      trx
        .selectFrom('conversations.code_sessions')
        .select([
          'id',
          'issue_key',
          'repo',
          'status',
          'base_branch',
          'work_branch',
          'pr_url',
          'checks',
          'rounds',
          'error',
          'answer',
          'question',
          'continues',
          'pull_request_id',
          'qa_report',
          'evidence_url',
          'duration_ms',
          'input_tokens',
          'output_tokens',
          'created_at',
          'finished_at',
        ])
        .where('employee_id', '=', id)
        .where('kind', '=', 'change')
        .orderBy('created_at', 'desc')
        .limit(20)
        .execute(),
    );
    return {
      work: rows.map((r) => ({
        ...r,
        checks: r.checks.map((c) => ({ name: c.name, command: c.command, ok: c.ok })),
        // A QA run's result, without the test output.
        qa: r.qa_report
          ? {
              verdict: r.qa_report.verdict,
              tested_url: r.qa_report.tested.url,
              tested_branch: r.qa_report.tested.branch,
              passed: r.qa_report.cases.filter((c) => c.result === 'passed').length,
              failed: r.qa_report.cases.filter((c) => c.result === 'failed').length,
              flaky: r.qa_report.cases.filter((c) => c.result === 'flaky').length,
              bugs: r.qa_report.bugs.map((b) => ({ title: b.title, severity: b.severity })),
              blocked: r.qa_report.blocked,
            }
          : null,
        qa_report: undefined,
        created_at: new Date(r.created_at).toISOString(),
        finished_at: r.finished_at ? new Date(r.finished_at).toISOString() : null,
      })),
    };
  });

  app.delete('/v1/employees/:id/tools/:kind', async (request, reply) => {
    const { member, ctx } = await requireMember(request, deps.db);
    const { id, kind } = toolParams.parse(request.params);
    await withTenant(deps.db, ctx.orgId, async (trx) => {
      const { credentialRef } = await disconnectTool(trx, ctx, member, { memberId: id, kind });
      if (credentialRef) await deleteSecret(trx, credentialRef);
    });
    request.log.info({ employee_id: id, kind }, 'employee tool disconnected');
    return reply.status(204).send();
  });
}
