import type { AiState, EmployeeTool, Integration, IntegrationSettings, Member, Tx } from '@aiw/db';
import { recordChange, type ActorContext } from '@aiw/platform';
import { WorkforceError } from './errors';
import { requireAdmin } from './guards';
import { transition } from './lifecycle';
import { findRoleTemplate, type IntegrationKey } from './role-templates';

/**
 * Tools (integrations): the organization connects a tool once (where it is, which projects
 * may be used), and each AI employee connects its own account on it during onboarding, as a
 * new hire would get their own logins. Credentials are encrypted in platform.secrets; this
 * module stores references only. Checking a credential against the tool is the caller's
 * job (the API uses the engine's connector), so this module stays free of tool APIs.
 */

/** Tools that can be connected today. The others show as coming in a later update. */
export const AVAILABLE_TOOLS: readonly IntegrationKey[] = ['jira', 'git_host', 'figma'];

export function toolAvailable(kind: string): boolean {
  return (AVAILABLE_TOOLS as readonly string[]).includes(kind);
}

const PROJECT_KEY = /^[A-Z][A-Z0-9_]{0,19}$/;

export function normalizeProjects(projects: string[]): string[] {
  const keys = [...new Set(projects.map((p) => p.trim().toUpperCase()).filter(Boolean))];
  const bad = keys.find((k) => !PROJECT_KEY.test(k));
  if (bad) {
    throw new WorkforceError(
      'invalid_value',
      `"${bad}" is not a project key (like PF)`,
      'projects',
    );
  }
  return keys;
}

/** "htmedia.atlassian.net/jira/…" → "https://htmedia.atlassian.net" */
export function normalizeSiteUrl(value: string): string {
  const raw = value.trim();
  let url: URL;
  try {
    url = new URL(/^https?:\/\//i.test(raw) ? raw : `https://${raw}`);
  } catch {
    throw new WorkforceError(
      'invalid_value',
      'Enter the site address, like yourcompany.atlassian.net',
      'base_url',
    );
  }
  if (url.protocol !== 'https:') {
    throw new WorkforceError('invalid_value', 'Use an https:// address', 'base_url');
  }
  if (!url.hostname.includes('.')) {
    throw new WorkforceError(
      'invalid_value',
      'Enter the full site address, like yourcompany.atlassian.net',
      'base_url',
    );
  }
  return `https://${url.host.toLowerCase()}`;
}

/** Code hosts the git tool can use. Bitbucket first. */
export const CODE_HOSTS = ['bitbucket', 'github'] as const;
export type CodeHost = (typeof CODE_HOSTS)[number];

const HOST_SITE: Record<CodeHost, string> = { bitbucket: 'bitbucket.org', github: 'github.com' };
/** GitHub names; Bitbucket workspace and repository slugs (lowercase there). */
const NAME = /^[A-Za-z0-9](?:[A-Za-z0-9._-]{0,99})$/;

/** The site address of a code host: "https://bitbucket.org". */
export function codeHostUrl(host: CodeHost): string {
  return `https://${HOST_SITE[host]}`;
}

function stripSite(host: CodeHost, value: string): string {
  return value
    .trim()
    .replace(new RegExp(`^(https?://)?(www\\.)?${HOST_SITE[host].replace('.', '\\.')}/`, 'i'), '')
    .replace(/^@/, '');
}

/**
 * Whose repositories: a Bitbucket workspace or a GitHub organization or user.
 * "https://bitbucket.org/acme/web" → "acme".
 */
export function normalizeCodeOwner(host: CodeHost, value: string): string {
  let owner = stripSite(host, value).split('/')[0]!.trim();
  if (host === 'bitbucket') owner = owner.toLowerCase();
  if (!NAME.test(owner)) {
    throw new WorkforceError(
      'invalid_value',
      host === 'bitbucket'
        ? 'Enter the Bitbucket workspace, like yourcompany'
        : 'Enter the GitHub organization or user, like yourcompany',
      'owner',
    );
  }
  return owner;
}

/** Repository names ("acme/web", "web.git", or a link), without duplicates. */
export function normalizeRepos(host: CodeHost, owner: string, repos: string[]): string[] {
  const names = [
    ...new Set(
      repos
        .map((r) =>
          stripSite(host, r)
            .replace(/\.git$/i, '')
            .replace(/\/+$/, ''),
        )
        .filter(Boolean)
        .map((r) => {
          const parts = r.split('/');
          if (parts.length >= 2 && parts[0]!.toLowerCase() !== owner.toLowerCase()) {
            throw new WorkforceError('invalid_value', `${r} is not in ${owner}`, 'repos');
          }
          const name = parts.length >= 2 ? parts[1]! : parts[0]!;
          return host === 'bitbucket' ? name.toLowerCase() : name;
        }),
    ),
  ];
  const bad = names.find((n) => !NAME.test(n));
  if (bad) throw new WorkforceError('invalid_value', `"${bad}" is not a repository name`, 'repos');
  return names;
}

/** The branch to read by default ("stage", "release/2.1"); empty: the main branch. */
export function normalizeBranch(value: string | undefined): string | undefined {
  const branch = (value ?? '').trim().replace(/^refs\/heads\//, '');
  if (!branch) return undefined;
  if (!/^(?!-)[\w./-]{1,200}$/.test(branch) || branch.includes('..')) {
    throw new WorkforceError('invalid_value', `"${branch}" is not a branch name`, 'branch');
  }
  return branch;
}

export async function listIntegrations(trx: Tx): Promise<Integration[]> {
  return trx.selectFrom('workforce.integrations').selectAll().orderBy('kind').execute();
}

export async function getIntegration(trx: Tx, kind: string): Promise<Integration | null> {
  return (
    (await trx
      .selectFrom('workforce.integrations')
      .selectAll()
      .where('kind', '=', kind)
      .executeTakeFirst()) ?? null
  );
}

/** Connect a tool for the organization, or change where it is and its projects (admins). */
export async function saveIntegration(
  trx: Tx,
  ctx: ActorContext,
  actor: Member,
  input: { kind: string; baseUrl: string; settings: IntegrationSettings },
): Promise<Integration> {
  requireAdmin(actor);
  if (!toolAvailable(input.kind)) {
    throw new WorkforceError('invalid_value', 'This tool cannot be connected yet');
  }
  const now = new Date();
  const before = await getIntegration(trx, input.kind);
  const row = await trx
    .insertInto('workforce.integrations')
    .values({
      org_id: ctx.orgId,
      kind: input.kind,
      base_url: input.baseUrl,
      settings: JSON.stringify(input.settings),
      created_by: actor.id,
      created_at: now,
      updated_at: now,
    })
    .onConflict((oc) =>
      oc.columns(['org_id', 'kind']).doUpdateSet({
        base_url: input.baseUrl,
        settings: JSON.stringify(input.settings),
        updated_at: now,
      }),
    )
    .returningAll()
    .executeTakeFirstOrThrow();
  await recordChange(trx, ctx, {
    action: before ? 'integration.updated' : 'integration.connected',
    resourceType: 'organization',
    resourceId: ctx.orgId,
    details: { kind: input.kind, base_url: input.baseUrl, settings: input.settings },
  });
  return row;
}

export async function listTools(trx: Tx, memberId: string): Promise<EmployeeTool[]> {
  return trx
    .selectFrom('workforce.employee_tools')
    .selectAll()
    .where('member_id', '=', memberId)
    .where('status', '<>', 'disconnected')
    .orderBy('kind')
    .execute();
}

async function loadAi(trx: Tx, id: string): Promise<Member> {
  const member = await trx
    .selectFrom('workforce.members')
    .selectAll()
    .where('id', '=', id)
    .where('type', '=', 'ai')
    .executeTakeFirst();
  if (!member) throw new WorkforceError('not_found', 'AI employee not found');
  if (member.status === 'terminated') {
    throw new WorkforceError('invalid_state', 'This employee was terminated');
  }
  return member;
}

/**
 * Connect an AI employee's own account on a tool. The caller has already checked the
 * account against the tool and stored the credential. Replaces an earlier connection to
 * the same tool and returns its credential reference so the caller can delete it.
 */
export async function connectTool(
  trx: Tx,
  ctx: ActorContext,
  actor: Member,
  input: {
    memberId: string;
    integration: Integration;
    account: { id: string; name: string; email: string | null };
    credentialRef: string;
    canAct: boolean;
    answerComments: boolean;
  },
): Promise<{ tool: EmployeeTool; replacedCredentialRef: string | null }> {
  requireAdmin(actor);
  const member = await loadAi(trx, input.memberId);
  const now = new Date();
  const previous = await trx
    .selectFrom('workforce.employee_tools')
    .selectAll()
    .where('member_id', '=', member.id)
    .where('integration_id', '=', input.integration.id)
    .where('status', '<>', 'disconnected')
    .executeTakeFirst();
  if (previous) {
    await trx
      .updateTable('workforce.employee_tools')
      .set({ status: 'disconnected', credential_ref: null, updated_at: now })
      .where('id', '=', previous.id)
      .execute();
  }
  const tool = await trx
    .insertInto('workforce.employee_tools')
    .values({
      org_id: ctx.orgId,
      member_id: member.id,
      integration_id: input.integration.id,
      kind: input.integration.kind,
      account_id: input.account.id,
      account_name: input.account.name,
      account_email: input.account.email,
      credential_ref: input.credentialRef,
      status: 'connected',
      can_act: input.canAct,
      answer_comments: input.answerComments,
      last_verified_at: now,
      last_error: null,
      created_by: actor.id,
      created_at: now,
      updated_at: now,
    })
    .returningAll()
    .executeTakeFirstOrThrow();
  await recordChange(
    trx,
    ctx,
    {
      action: 'tool.connected',
      resourceType: 'member',
      resourceId: member.id,
      details: {
        kind: tool.kind,
        account_name: tool.account_name,
        account_email: tool.account_email,
        can_act: tool.can_act,
        answer_comments: tool.answer_comments,
      },
    },
    {
      type: 'EmployeeToolConnected',
      aggregateType: 'member',
      aggregateId: member.id,
      data: { kind: tool.kind, tool_id: tool.id },
    },
  );
  await advanceOnboarding(trx, ctx, member.id);
  return { tool, replacedCredentialRef: previous?.credential_ref ?? null };
}

/** Change what the employee may do with a connected tool. */
export async function updateTool(
  trx: Tx,
  ctx: ActorContext,
  actor: Member,
  input: { memberId: string; kind: string; canAct?: boolean; answerComments?: boolean },
): Promise<EmployeeTool> {
  requireAdmin(actor);
  const member = await loadAi(trx, input.memberId);
  const tool = await trx
    .updateTable('workforce.employee_tools')
    .set({
      ...(input.canAct !== undefined ? { can_act: input.canAct } : {}),
      ...(input.answerComments !== undefined ? { answer_comments: input.answerComments } : {}),
      updated_at: new Date(),
    })
    .where('member_id', '=', member.id)
    .where('kind', '=', input.kind)
    .where('status', '<>', 'disconnected')
    .returningAll()
    .executeTakeFirst();
  if (!tool) throw new WorkforceError('not_found', 'This tool is not connected');
  await recordChange(trx, ctx, {
    action: 'tool.updated',
    resourceType: 'member',
    resourceId: member.id,
    details: { kind: tool.kind, can_act: tool.can_act, answer_comments: tool.answer_comments },
  });
  return tool;
}

/** Disconnect the employee's account on a tool. Returns the credential to delete. */
export async function disconnectTool(
  trx: Tx,
  ctx: ActorContext,
  actor: Member,
  input: { memberId: string; kind: string },
): Promise<{ credentialRef: string | null }> {
  requireAdmin(actor);
  const member = await loadAi(trx, input.memberId);
  const tool = await trx
    .selectFrom('workforce.employee_tools')
    .selectAll()
    .where('member_id', '=', member.id)
    .where('kind', '=', input.kind)
    .where('status', '<>', 'disconnected')
    .executeTakeFirst();
  if (!tool) throw new WorkforceError('not_found', 'This tool is not connected');
  await trx
    .updateTable('workforce.employee_tools')
    .set({ status: 'disconnected', credential_ref: null, updated_at: new Date() })
    .where('id', '=', tool.id)
    .execute();
  await recordChange(
    trx,
    ctx,
    {
      action: 'tool.disconnected',
      resourceType: 'member',
      resourceId: member.id,
      details: { kind: tool.kind, account_name: tool.account_name },
    },
    {
      type: 'EmployeeToolDisconnected',
      aggregateType: 'member',
      aggregateId: member.id,
      data: { kind: tool.kind, tool_id: tool.id },
    },
  );
  return { credentialRef: tool.credential_ref };
}

/** Record that a connected account stopped working (or works again), for the dashboard. */
export async function noteToolCheck(
  trx: Tx,
  toolId: string,
  result: { ok: true } | { ok: false; error: string },
): Promise<void> {
  await trx
    .updateTable('workforce.employee_tools')
    .set(
      result.ok
        ? {
            status: 'connected',
            last_error: null,
            last_verified_at: new Date(),
            updated_at: new Date(),
          }
        : { status: 'failed', last_error: result.error.slice(0, 2000), updated_at: new Date() },
    )
    .where('id', '=', toolId)
    .where('status', '<>', 'disconnected')
    .execute();
}

/**
 * Onboarding step 3: once every required tool that can be connected today is connected,
 * the employee is set up and goes active (repositories are added per employee later and
 * are checked when ticket work starts). An employee left part-way through these last
 * steps is walked on too. Safe to call any time.
 */
export async function advanceOnboarding(
  trx: Tx,
  ctx: ActorContext,
  memberId: string,
): Promise<AiState> {
  let member = await loadAi(trx, memberId);
  if (member.status === 'integrations_pending') {
    const profile = await trx
      .selectFrom('workforce.ai_profiles')
      .select('role_key')
      .where('member_id', '=', memberId)
      .executeTakeFirst();
    const template = profile ? findRoleTemplate(profile.role_key) : undefined;
    const needed = (template?.integrations ?? [])
      .filter((i) => i.required && toolAvailable(i.key))
      .map((i) => i.key as string);
    const connected = new Set(
      (await listTools(trx, memberId)).filter((t) => t.status === 'connected').map((t) => t.kind),
    );
    if (!needed.every((k) => connected.has(k))) return member.status as AiState;
    member = await transition(trx, ctx, member, 'permissions_configured', {
      reason: 'tools_connected',
    });
  }
  if (member.status === 'permissions_configured') {
    member = await transition(trx, ctx, member, 'environment_ready', {
      reason: 'onboarding_complete',
    });
  }
  if (member.status === 'environment_ready') {
    member = await transition(trx, ctx, member, 'active', { reason: 'onboarding_complete' });
  }
  return member.status as AiState;
}
