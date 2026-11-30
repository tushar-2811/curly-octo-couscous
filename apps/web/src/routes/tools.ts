import { withTenant, type EmployeeTool, type Integration, type Member } from '@aiw/db';
import { TicketError } from '@aiw/engine';
import { deleteSecret, readSecret, storeSecret } from '@aiw/platform';
import {
  AVAILABLE_TOOLS,
  connectTool,
  disconnectTool,
  getIntegration,
  listIntegrations,
  normalizeProjects,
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

const integrationBody = z.object({
  base_url: z.string().trim().min(1, 'Enter the site address').max(500),
  projects: z.array(z.string().trim().max(20)).max(50).default([]),
});

const connectBody = z.object({
  account_email: z.email('Enter the email of its account').max(254),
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
function toolProblem(err: unknown, log: FastifyBaseLogger): AppError {
  const code = err instanceof TicketError ? err.code : 'unknown';
  log.warn({ err, code }, 'checking the tool account failed');
  if (code === 'auth') {
    return new AppError(422, 'tool_auth', 'The account was not accepted', undefined, {
      errors: [{ path: 'api_token', message: 'Jira did not accept this email and API token' }],
    });
  }
  if (code === 'forbidden') {
    return new AppError(
      422,
      'tool_forbidden',
      'The account may not use Jira',
      err instanceof Error ? err.message : undefined,
    );
  }
  if (code === 'not_found' || code === 'bad_request') {
    return new AppError(422, 'tool_not_found', 'Jira was not found at this address', undefined, {
      errors: [{ path: 'base_url', message: 'Check the site address' }],
    });
  }
  return new AppError(
    502,
    'tool_unavailable',
    'Jira could not be reached',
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
    const body = integrationBody.parse(request.body);
    const baseUrl = normalizeSiteUrl(body.base_url);
    const projects = normalizeProjects(body.projects);
    const row = await withTenant(deps.db, ctx.orgId, (trx) =>
      saveIntegration(trx, ctx, member, { kind, baseUrl, settings: { projects } }),
    );
    request.log.info({ kind, site: new URL(baseUrl).host, projects }, 'integration saved');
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
      throw new AppError(409, 'integration_missing', 'Set up Jira for the organization first');
    }
    const started = performance.now();
    let checked;
    try {
      checked = await tools.verify({
        kind,
        baseUrl: integration.base_url,
        projects: integration.settings.projects ?? [],
        email: body.account_email,
        secret: body.api_token,
      });
    } catch (err) {
      throw toolProblem(err, request.log);
    }
    if (checked.missingProjects.length > 0) {
      throw new AppError(
        422,
        'tool_projects',
        'This account cannot see every allowed project',
        `Give it access to ${checked.missingProjects.join(', ')} in Jira, or change the allowed projects.`,
      );
    }
    const { tool, replaced } = await withTenant(deps.db, ctx.orgId, async (trx) => {
      const ref = await storeSecret(trx, tools.secrets, ctx.orgId, `tool:${kind}`, body.api_token);
      const out = await connectTool(trx, ctx, member, {
        memberId: id,
        integration,
        account: { ...checked.account, email: checked.account.email ?? body.account_email },
        credentialRef: ref,
        canAct: body.can_act,
        answerComments: body.answer_comments,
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
      if (!tool?.credential_ref || !tool.account_email) return null;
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
        projects: found.integration.settings.projects ?? [],
        email: found.email,
        secret: found.secret,
      });
      result =
        checked.missingProjects.length > 0
          ? { ok: false, error: `It cannot see ${checked.missingProjects.join(', ')} any more` }
          : { ok: true };
    } catch (err) {
      const code = err instanceof TicketError ? err.code : 'unknown';
      if (code === 'unavailable' || code === 'timeout' || code === 'rate_limited')
        throw toolProblem(err, request.log);
      result = {
        ok: false,
        error:
          code === 'auth' ? 'Jira no longer accepts its API token' : `Jira refused it (${code})`,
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
