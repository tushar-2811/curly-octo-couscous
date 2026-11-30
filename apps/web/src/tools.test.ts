import { randomBytes } from 'node:crypto';
import { Writable } from 'node:stream';
import { createDb, createMigrator, withTenant } from '@aiw/db';
import { TicketDirectory, TicketError, type TicketWriter } from '@aiw/engine';
import { createLogger } from '@aiw/logger';
import { SecretBox } from '@aiw/platform';
import type { FastifyInstance, LightMyRequestResponse } from 'fastify';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildApp } from './app';
import type { ToolDeps } from './auth';
import { SESSION_COOKIE, SessionCodec } from './session';

const url = process.env.TEST_DATABASE_URL;

describe.skipIf(!url)('tools API (integrations during onboarding)', () => {
  const logger = createLogger({
    service: 'web',
    destination: new Writable({ write: (_c, _e, cb) => cb() }),
  });
  const db = createDb({ connectionString: url ?? 'postgres://unused', logger });
  const run = Date.now().toString(36);
  const domain = `tools-${run}.test`;
  const secrets = new SecretBox(randomBytes(32).toString('base64'));
  /** A fake Jira check: a refused token, an unseen project, or the account. */
  let accountOk = true;
  const verify: ToolDeps['verify'] = async ({ kind, settings, email, secret }) => {
    if (secret.startsWith('bad') || !accountOk) throw new TicketError('auth', 'refused', 401);
    if (kind === 'git_host') {
      return {
        account:
          settings.host === 'github'
            ? { id: '42', name: 'nova-ai', email: null }
            : { id: 'acc-bb', name: 'Nova (Bitbucket)', email },
        missing: (settings.repos ?? []).filter((r) => r === 'secret-repo'),
      };
    }
    return {
      account: { id: 'acc-nova', name: 'Nova (Atlassian)', email },
      missing: (settings.projects ?? []).filter((p) => p === 'SEC'),
    };
  };
  const built: { secret: string; projects: string[]; baseUrl: string }[] = [];
  const directory = new TicketDirectory({
    db,
    secrets,
    logger,
    create: (input) => {
      built.push({ secret: input.secret, projects: input.projects, baseUrl: input.baseUrl });
      return { provider: 'jira', name: 'Jira', site: new URL(input.baseUrl).host } as TicketWriter;
    },
  });
  let app: FastifyInstance;
  let admin = '';
  let member = '';
  let orgId = '';
  let employeeId = '';

  const cookieFrom = (res: LightMyRequestResponse) =>
    `${SESSION_COOKIE}=${res.cookies.find((c) => c.name === SESSION_COOKIE)?.value}`;
  const call = (
    cookie: string,
    method: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE',
    path: string,
    payload?: object,
  ) => app.inject({ method, url: path, headers: { cookie }, ...(payload ? { payload } : {}) });
  const signIn = async (email: string, name: string) =>
    cookieFrom(
      await app.inject({ method: 'POST', url: '/v1/auth/dev-login', payload: { email, name } }),
    );
  const detail = async () => (await call(admin, 'GET', `/v1/employees/${employeeId}`)).json();

  beforeAll(async () => {
    const up = await createMigrator(db as never).migrateToLatest();
    if (up.error) throw up.error;
    app = await buildApp({
      logger,
      meta: { service: 'web', version: 't', env: 'test' },
      readinessChecks: {},
      auth: {
        db,
        codec: new SessionCodec('s'.repeat(32), 1),
        secureCookies: false,
        devLogin: true,
        tools: { secrets, verify },
      },
    });
    const created = await call(await signIn(`owner@${domain}`, 'Owner'), 'POST', '/v1/orgs', {
      name: 'Tools Co',
      domain,
    });
    admin = cookieFrom(created);
    orgId = created.json().organization.id;
    const hired = await call(admin, 'POST', '/v1/employees', {
      display_name: 'Nova',
      role_key: 'frontend_engineer',
      email: `nova@${domain}`,
    });
    employeeId = hired.json().employee.id;
    await call(admin, 'POST', '/v1/members', {
      display_name: 'Mia',
      email: `mia@${domain}`,
      title: null,
      role: 'member',
      org_unit_id: null,
      manager_id: null,
    });
    member = await signIn(`mia@${domain}`, 'Mia');
    // As after its Google account was linked: now connecting its tools.
    await withTenant(db, orgId, (trx) =>
      trx
        .updateTable('workforce.members')
        .set({ status: 'integrations_pending' })
        .where('id', '=', employeeId)
        .execute(),
    );
  });
  afterAll(async () => {
    await app.close();
    await db.destroy();
  });

  const connect = (over: object = {}) =>
    call(admin, 'POST', `/v1/employees/${employeeId}/tools/jira`, {
      account_email: `nova@${domain}`,
      api_token: 'token-1234567890',
      can_act: true,
      answer_comments: true,
      ...over,
    });

  it('needs the organization to set up Jira first, by an admin', async () => {
    expect((await connect()).json().code).toBe('integration_missing');
    const refused = await call(member, 'PUT', '/v1/integrations/jira', {
      base_url: 'acme.atlassian.net',
    });
    expect(refused.statusCode).toBe(403);
    const bad = await call(admin, 'PUT', '/v1/integrations/jira', {
      base_url: 'acme.atlassian.net',
      projects: ['pf', 'not a key'],
    });
    expect(bad.statusCode).toBe(422);
    expect(bad.json().errors[0].path).toBe('projects');

    const saved = await call(admin, 'PUT', '/v1/integrations/jira', {
      base_url: 'acme.atlassian.net/jira/software/projects/PF/boards/1',
      projects: ['pf', 'SEC'],
    });
    expect(saved.statusCode).toBe(200);
    expect(saved.json().integration).toMatchObject({
      base_url: 'https://acme.atlassian.net',
      site: 'acme.atlassian.net',
      projects: ['PF', 'SEC'],
    });
  });

  it('checks the account with Jira before saving it', async () => {
    const refused = await connect({ api_token: 'bad-token-12345' });
    expect(refused.statusCode).toBe(422);
    expect(refused.json().errors).toEqual([
      { path: 'api_token', message: 'Jira did not accept this email and API token' },
    ]);
    const unseen = await connect();
    expect(unseen.statusCode).toBe(422);
    expect(unseen.json()).toMatchObject({ code: 'tool_projects' });
    expect(unseen.json().detail).toContain('SEC');
    await call(admin, 'PUT', '/v1/integrations/jira', {
      base_url: 'acme.atlassian.net',
      projects: ['PF'],
    });
  });

  it('connects its own account, stores the token encrypted and moves onboarding on', async () => {
    const res = await connect();
    expect(res.statusCode).toBe(201);
    expect(res.json().tool).toMatchObject({
      kind: 'jira',
      status: 'connected',
      account_name: 'Nova (Atlassian)',
      can_act: true,
      answer_comments: true,
    });
    const d = await detail();
    // GitHub is required too, so onboarding waits for it.
    expect(d.employee.status).toBe('integrations_pending');
    expect(d.onboarding.checks.find((c: { key: string }) => c.key === 'jira')).toMatchObject({
      status: 'passed',
      detail: 'Connected as Nova (Atlassian)',
    });
    expect(d.onboarding.checks.find((c: { key: string }) => c.key === 'git_host')).toMatchObject({
      required: true,
      status: 'pending',
    });
    expect(d.tools.integrations[0].site).toBe('acme.atlassian.net');
    expect(d.ticket_intake).toMatchObject({ tracker: 'Jira', site: 'acme.atlassian.net' });

    const stored = await withTenant(db, orgId, (trx) =>
      trx
        .selectFrom('platform.secrets')
        .select('ciphertext')
        .where('purpose', '=', 'tool:jira')
        .execute(),
    );
    expect(stored).toHaveLength(1);
    expect(stored[0]!.ciphertext).not.toContain('token-1234567890');
  });

  it('connects its Bitbucket account for the allowed repositories, then onboarding moves on', async () => {
    const git = (body: object) =>
      call(admin, 'POST', `/v1/employees/${employeeId}/tools/git_host`, {
        api_token: 'ATATT-1234567890abcdef',
        ...body,
      });
    expect((await git({ account_email: `nova@${domain}` })).json().code).toBe(
      'integration_missing',
    );
    const badRepo = await call(admin, 'PUT', '/v1/integrations/git_host', {
      owner: 'acme',
      repos: ['other/web'],
    });
    expect(badRepo.statusCode).toBe(422);
    expect(badRepo.json().errors[0].path).toBe('repos');
    // Bitbucket is the default host; links and odd spellings are tidied.
    const saved = await call(admin, 'PUT', '/v1/integrations/git_host', {
      owner: 'https://bitbucket.org/Acme/web',
      repos: ['acme/web', 'API.git', 'https://bitbucket.org/acme/web/', 'secret-repo'],
    });
    expect(saved.json().integration).toMatchObject({
      kind: 'git_host',
      host: 'bitbucket',
      site: 'bitbucket.org',
      owner: 'acme',
      repos: ['web', 'api', 'secret-repo'],
    });
    // Bitbucket signs in with the Atlassian email and an API token.
    const noEmail = await git({});
    expect(noEmail.statusCode).toBe(422);
    expect(noEmail.json().errors[0].path).toBe('account_email');
    const unseen = await git({ account_email: `nova@${domain}` });
    expect(unseen.statusCode).toBe(422);
    expect(unseen.json().detail).toContain('secret-repo');
    expect(unseen.json().detail).toContain('in Bitbucket');
    const badBranch = await call(admin, 'PUT', '/v1/integrations/git_host', {
      owner: 'acme',
      repos: ['web'],
      branch: '--upload-pack=x',
    });
    expect(badBranch.statusCode).toBe(422);
    expect(badBranch.json().errors[0].path).toBe('branch');
    const withBranch = await call(admin, 'PUT', '/v1/integrations/git_host', {
      owner: 'acme',
      repos: ['web', 'api'],
      branch: 'refs/heads/stage',
    });
    expect(withBranch.json().integration.branch).toBe('stage');

    const res = await git({ account_email: `nova@${domain}` });
    expect(res.statusCode).toBe(201);
    expect(res.json().tool).toMatchObject({ kind: 'git_host', account_name: 'Nova (Bitbucket)' });
    const d = await detail();
    expect(d.employee.status).toBe('permissions_configured');
    expect(d.onboarding.checks.find((c: { key: string }) => c.key === 'git_host')).toMatchObject({
      label: 'Bitbucket or GitHub',
      status: 'passed',
      detail: 'Connected as Nova (Bitbucket)',
    });
    // The ticket tracker is unaffected by the code host.
    expect((await directory.forEmployee(orgId, employeeId))?.canAct).toBe(true);
  });

  it('can use GitHub instead, with a token alone', async () => {
    const saved = await call(admin, 'PUT', '/v1/integrations/git_host', {
      host: 'github',
      owner: '@Acme',
      repos: ['web'],
    });
    expect(saved.json().integration).toMatchObject({
      host: 'github',
      site: 'github.com',
      owner: 'Acme',
    });
    const res = await call(admin, 'POST', `/v1/employees/${employeeId}/tools/git_host`, {
      api_token: 'ghp_1234567890abcdef',
    });
    expect(res.statusCode).toBe(201);
    expect(res.json().tool.account_name).toBe('nova-ai');
  });

  it('gives the engine a tracker built from the employee’s own account', async () => {
    const t = await directory.forEmployee(orgId, employeeId);
    expect(t).toMatchObject({ canAct: true, answerComments: true });
    expect(built.at(-1)).toEqual({
      secret: 'token-1234567890',
      projects: ['PF'],
      baseUrl: 'https://acme.atlassian.net',
    });
    // Reused until the connection changes.
    await directory.forEmployee(orgId, employeeId);
    expect(built).toHaveLength(1);
    const readers = await directory.commentReaders();
    expect(readers.find((r) => r.orgId === orgId)?.employeeIds).toEqual([employeeId]);
  });

  it('changes what it may do, rechecks the account, and disconnects', async () => {
    const off = await call(admin, 'PATCH', `/v1/employees/${employeeId}/tools/jira`, {
      answer_comments: false,
    });
    expect(off.json().tool.answer_comments).toBe(false);
    expect((await directory.commentReaders()).some((r) => r.orgId === orgId)).toBe(false);
    expect((await directory.forEmployee(orgId, employeeId))?.answerComments).toBe(false);

    accountOk = false;
    const checked = await call(admin, 'POST', `/v1/employees/${employeeId}/tools/jira/check`);
    expect(checked.json().tool).toMatchObject({
      status: 'failed',
      last_error: 'Jira no longer accepts its token',
    });
    expect(await directory.forEmployee(orgId, employeeId)).toBeNull();
    accountOk = true;

    const gone = await call(admin, 'DELETE', `/v1/employees/${employeeId}/tools/jira`);
    expect(gone.statusCode).toBe(204);
    // Only GitHub is left.
    expect((await detail()).tools.connected.map((t: { kind: string }) => t.kind)).toEqual([
      'git_host',
    ]);
    const left = await withTenant(db, orgId, (trx) =>
      trx.selectFrom('platform.secrets').select('id').where('purpose', '=', 'tool:jira').execute(),
    );
    expect(left).toEqual([]);
  });
});
