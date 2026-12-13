import { withTenant, type RepoSetup } from '@aiw/db';
import {
  CodeHostError,
  codeAccountFor,
  codeHostFor,
  detectStack,
  outsideSpecialty,
  type CodeHostClient,
  type RepoInfo,
  type Stack,
} from '@aiw/engine';
import {
  findRoleTemplate,
  getIntegration,
  listSetups,
  recheckSetup,
  removeRepoKey,
  selectRepos,
  setRepoKey,
  setRepoKeys,
  updateSetup,
} from '@aiw/workforce';
import type { FastifyBaseLogger, FastifyInstance } from 'fastify';
import { z } from 'zod';
import { requireMember, type AuthDeps } from '../auth';
import { AppError } from '../errors';

/**
 * Repositories an AI employee works in. With its code host account connected, the picker
 * lists the repositories that account can open, each labelled with its kind of project and
 * whether it is in the employee's specialty. Picked repositories get a setup check (in the
 * worker); admins change commands and add the keys a setup asks for. Key values are stored
 * encrypted and never returned.
 */

/** Repositories whose kind is worked out when the list is opened (most recently changed). */
const DETECT_LIMIT = 40;
const LIST_LIMIT = 200;

const employeeParam = z.object({ id: z.uuid() });
const setupParam = z.object({ id: z.uuid() });

const selectBody = z.object({
  repos: z
    .array(
      z.object({
        name: z.string().trim().min(1).max(100),
        branch: z.string().trim().max(250).nullable().optional(),
      }),
    )
    .max(50),
});

const updateBody = z
  .object({
    branch: z.string().trim().max(250).nullable().optional(),
    image: z.string().max(200).optional(),
    install: z.string().max(600).optional(),
    checks: z.array(z.string().max(600)).max(10).optional(),
    preview: z.string().max(600).optional(),
    previewLogin: z.string().max(200).optional(),
    services: z
      .array(z.enum(['postgres', 'mysql', 'redis', 'mongo']))
      .max(4)
      .nullable()
      .optional(),
  })
  .refine((b) => Object.keys(b).length > 0, 'Nothing to change');

const keyBody = z.object({
  kind: z.enum(['env', 'file']),
  name: z.string().trim().min(1, 'Enter a name').max(200),
  value: z.string().min(1, 'Enter the value').max(64_000),
  use: z.enum(['install', 'all', 'preview']).default('all'),
});

/** A setup for the dashboard: never the key values or their references. */
export function setupDto(s: RepoSetup) {
  return {
    id: s.id,
    repo: s.repo,
    branch: s.branch,
    status: s.status,
    stack: s.stack_key ? { key: s.stack_key, label: s.stack_label } : null,
    overrides: s.overrides,
    build: s.build,
    findings: s.findings,
    results: s.results.map((r) => ({
      name: r.name,
      command: r.command,
      ok: r.ok,
      duration_ms: r.duration_ms,
      ...(r.output ? { output: r.output } : {}),
    })),
    keys: s.secrets.map((k) => ({
      name: k.name,
      kind: k.kind,
      use: k.use,
      updated_at: k.updated_at,
    })),
    error: s.error,
    duration_ms: s.duration_ms,
    checked_at: s.checked_at ? new Date(s.checked_at).toISOString() : null,
    updated_at: new Date(s.updated_at).toISOString(),
  };
}

function hostProblem(err: unknown, log: FastifyBaseLogger): AppError {
  if (err instanceof CodeHostError) {
    log.warn({ err, code: err.code }, 'code host call failed');
    if (err.code === 'auth' || err.code === 'forbidden') {
      return new AppError(
        502,
        'code_host_refused',
        'The code host refused the employee’s account',
        'Check or reconnect its Bitbucket or GitHub account under Tools.',
      );
    }
    if (err.code === 'rate_limited') {
      return new AppError(
        503,
        'code_host_busy',
        'The code host is limiting requests',
        'Try again in a minute.',
      );
    }
    return new AppError(
      502,
      'code_host_unavailable',
      'The code host did not answer',
      'Try again in a moment.',
    );
  }
  return err as AppError;
}

/** Up to `n` calls at once. */
async function pool<T, R>(items: T[], n: number, fn: (t: T) => Promise<R>): Promise<R[]> {
  const out: R[] = new Array(items.length);
  let next = 0;
  await Promise.all(
    Array.from({ length: Math.min(n, items.length) }, async () => {
      while (next < items.length) {
        const i = next++;
        out[i] = await fn(items[i]!);
      }
    }),
  );
  return out;
}

export function registerRepoRoutes(app: FastifyInstance, deps: AuthDeps): void {
  const secrets = () => {
    if (!deps.tools) {
      throw new AppError(
        503,
        'tools_not_configured',
        'Keys cannot be stored yet',
        'Set TOKEN_ENCRYPTION_KEY so keys can be stored encrypted.',
      );
    }
    return deps.tools.secrets;
  };
  const clientFor = async (orgId: string, employeeId: string) => {
    const account = await codeAccountFor({ db: deps.db, secrets: secrets() }, orgId, employeeId);
    if (!account) {
      throw new AppError(
        409,
        'code_host_missing',
        'Connect the employee’s Bitbucket or GitHub account first',
      );
    }
    const client: CodeHostClient = (deps.tools?.codeHost ?? codeHostFor)(account);
    return { account, client };
  };
  const start = async (orgId: string, ids: string[], log: FastifyBaseLogger) => {
    for (const id of ids) {
      try {
        if (!deps.repoChecks) throw new Error('repository checks are not configured');
        await deps.repoChecks.start(orgId, id);
      } catch (err) {
        // The setup stays queued; the dashboard says the check has not started.
        log.error({ err, setup_id: id }, 'could not start a repository check');
      }
    }
  };

  /** The repositories the employee's account can open, with their kind of project. */
  app.get('/v1/employees/:id/repos/available', async (request) => {
    const { ctx } = await requireMember(request, deps.db);
    const { id } = employeeParam.parse(request.params);
    const [profile, setups] = await withTenant(deps.db, ctx.orgId, (trx) =>
      Promise.all([
        trx
          .selectFrom('workforce.ai_profiles')
          .select('role_key')
          .where('member_id', '=', id)
          .executeTakeFirst(),
        listSetups(trx, id),
      ]),
    );
    if (!profile) throw new AppError(404, 'not_found', 'AI employee not found');
    const specialty = findRoleTemplate(profile.role_key)?.specialty ?? null;
    const { account, client } = await clientFor(ctx.orgId, id);
    const started = performance.now();
    let repos: RepoInfo[];
    try {
      repos = await client.listRepos(account.owner, LIST_LIMIT);
    } catch (err) {
      throw hostProblem(err, request.log);
    }
    const picked = new Set(setups.map((s) => s.repo));
    // Work out the kind of the most recently changed ones (and every picked one).
    const toDetect = repos.filter((r, i) => i < DETECT_LIMIT || picked.has(r.name));
    const stacks = new Map<string, Stack | null>();
    await pool(toDetect, 6, async (r) => {
      try {
        stacks.set(
          r.name,
          detectStack(await client.rootFiles(account.owner, r.name, r.mainBranch ?? 'HEAD')),
        );
      } catch (err) {
        request.log.warn({ err, repo: r.name }, 'could not read a repository’s files');
        stacks.set(r.name, null);
      }
    });
    request.log.info(
      {
        repos: repos.length,
        detected: toDetect.length,
        ms: Math.round(performance.now() - started),
      },
      'repositories listed',
    );
    return {
      host: account.host,
      owner: account.owner,
      specialty,
      truncated: repos.length >= LIST_LIMIT,
      repos: repos.map((r) => {
        const stack = stacks.get(r.name) ?? null;
        const setup = setups.find((s) => s.repo === r.name);
        return {
          name: r.name,
          main_branch: r.mainBranch,
          updated_at: r.updatedAt,
          description: r.description,
          stack,
          /** Null: not looked at (pick it to check). */
          outside_specialty: stack ? outsideSpecialty(stack, specialty) : null,
          selected: Boolean(setup),
          branch: setup?.branch ?? null,
        };
      }),
    };
  });

  /** A repository's branches, for choosing which one to work from. */
  app.get('/v1/employees/:id/repos/:repo/branches', async (request) => {
    const { ctx } = await requireMember(request, deps.db);
    const { id, repo } = z
      .object({ id: z.uuid(), repo: z.string().regex(/^[A-Za-z0-9._-]{1,100}$/) })
      .parse(request.params);
    const { account, client } = await clientFor(ctx.orgId, id);
    try {
      return { branches: await client.listBranches(account.owner, repo, 100) };
    } catch (err) {
      throw hostProblem(err, request.log);
    }
  });

  /** Choose the repositories to work in (admins); new or moved ones are checked. */
  app.put('/v1/employees/:id/repos', async (request) => {
    const { member, ctx } = await requireMember(request, deps.db);
    const { id } = employeeParam.parse(request.params);
    const body = selectBody.parse(request.body);
    const integration = await withTenant(deps.db, ctx.orgId, (trx) =>
      getIntegration(trx, 'git_host'),
    );
    if (!integration) {
      throw new AppError(
        409,
        'integration_missing',
        'Set up the code host for the organization first',
      );
    }
    const result = await withTenant(deps.db, ctx.orgId, (trx) =>
      selectRepos(trx, ctx, member, { employeeId: id, repos: body.repos }),
    );
    request.log.info(
      { repos: body.repos.map((r) => r.name), checking: result.toCheck.length },
      'repositories selected',
    );
    await start(ctx.orgId, result.toCheck, request.log);
    return { setups: result.setups.map(setupDto) };
  });

  /** Repository setups: every one, or those one employee works in (?employee_id=). */
  app.get('/v1/repo-setups', async (request) => {
    const { ctx } = await requireMember(request, deps.db);
    const { employee_id } = z.object({ employee_id: z.uuid().optional() }).parse(request.query);
    const setups = await withTenant(deps.db, ctx.orgId, (trx) => listSetups(trx, employee_id));
    return { setups: setups.map(setupDto), checks_configured: Boolean(deps.repoChecks) };
  });

  /** Change a repository's branch or commands (admins); it is checked again. */
  app.patch('/v1/repo-setups/:id', async (request) => {
    const { member, ctx } = await requireMember(request, deps.db);
    const { id } = setupParam.parse(request.params);
    const body = updateBody.parse(request.body);
    const row = await withTenant(deps.db, ctx.orgId, (trx) =>
      updateSetup(trx, ctx, member, id, body),
    );
    await start(ctx.orgId, [id], request.log);
    return { setup: setupDto(row) };
  });

  app.post('/v1/repo-setups/:id/check', async (request) => {
    const { member, ctx } = await requireMember(request, deps.db);
    const { id } = setupParam.parse(request.params);
    const row = await withTenant(deps.db, ctx.orgId, (trx) => recheckSetup(trx, member, id));
    await start(ctx.orgId, [id], request.log);
    return { setup: setupDto(row) };
  });

  /** Add or replace a key the project needs (admins). The value is never returned. */
  app.put('/v1/repo-setups/:id/keys', async (request) => {
    const { member, ctx } = await requireMember(request, deps.db);
    const { id } = setupParam.parse(request.params);
    const body = keyBody.parse(request.body);
    const box = secrets();
    const row = await withTenant(deps.db, ctx.orgId, (trx) =>
      setRepoKey(trx, ctx, member, box, id, body),
    );
    request.log.info(
      { setup_id: id, key: body.name, kind: body.kind, use: body.use },
      'repository key saved',
    );
    await start(ctx.orgId, [id], request.log);
    return { setup: setupDto(row) };
  });

  /** Add many settings at once, pasted as a .env file (admins). Values are never returned. */
  app.put('/v1/repo-setups/:id/keys/env', async (request) => {
    const { member, ctx } = await requireMember(request, deps.db);
    const { id } = setupParam.parse(request.params);
    const body = z
      .object({
        text: z.string().min(1, 'Paste the settings').max(200_000),
        use: z.enum(['install', 'all']).default('all'),
      })
      .parse(request.body);
    const box = secrets();
    const r = await withTenant(deps.db, ctx.orgId, (trx) =>
      setRepoKeys(trx, ctx, member, box, id, body),
    );
    request.log.info(
      {
        setup_id: id,
        saved: r.saved.length,
        replaced: r.replaced.length,
        skipped: r.skipped.length,
      },
      'repository settings pasted',
    );
    await start(ctx.orgId, [id], request.log);
    return { setup: setupDto(r.setup), saved: r.saved, replaced: r.replaced, skipped: r.skipped };
  });

  app.delete('/v1/repo-setups/:id/keys/:name', async (request) => {
    const { member, ctx } = await requireMember(request, deps.db);
    const { id, name } = z
      .object({ id: z.uuid(), name: z.string().min(1).max(200) })
      .parse(request.params);
    const row = await withTenant(deps.db, ctx.orgId, (trx) =>
      removeRepoKey(trx, ctx, member, id, name),
    );
    request.log.info({ setup_id: id, key: name }, 'repository key removed');
    await start(ctx.orgId, [id], request.log);
    return { setup: setupDto(row) };
  });
}
