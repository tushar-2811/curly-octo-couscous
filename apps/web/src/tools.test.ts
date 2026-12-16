import { randomBytes } from 'node:crypto';
import { Writable } from 'node:stream';
import { createDb, createMigrator, withTenant } from '@aiw/db';
import { continueOnboarding } from '@aiw/workforce';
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
    if (kind === 'figma') {
      if (secret.startsWith('figd_bad')) throw new TicketError('auth', 'refused', 401);
      return { account: { id: 'u1', name: 'Nova Designs', email: 'nova@figma.test' }, missing: [] };
    }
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
  /** The code host as the employee's account sees it. */
  const fakeHost = {
    host: 'github',
    me: async () => ({ id: '42', name: 'nova-ai', email: null }),
    ownerExists: async () => true,
    repoAccess: async () => [],
    findPullRequest: async () => null,
    openPullRequest: async () => ({ id: '1', url: '' }),
    listRepos: async () => [
      { name: 'web', mainBranch: 'main', updatedAt: '2026-11-30T00:00:00Z', description: 'Site' },
      { name: 'mobile', mainBranch: 'main', updatedAt: null, description: null },
      { name: 'broken', mainBranch: 'main', updatedAt: null, description: null },
    ],
    listBranches: async () => ['main', 'stage'],
    rootFiles: async (_o: string, repo: string) => {
      if (repo === 'broken') throw new Error('unreadable');
      return repo === 'web'
        ? { files: ['package.json'], packageJson: JSON.stringify({ dependencies: { next: '15' } }) }
        : { files: ['pubspec.yaml'], packageJson: null };
    },
    pullRequestState: async () => 'open' as const,
    pullRequestComments: async () => [],
    commentOnPullRequest: async () => {},
  };
  const started: string[] = [];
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
        tools: { secrets, verify, codeHost: () => fakeHost },
        repoChecks: { start: async (_org, id) => void started.push(id) },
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

    // Its account linked again after the tools: onboarding goes straight past them.
    await withTenant(db, orgId, (trx) =>
      trx
        .updateTable('workforce.members')
        .set({ status: 'identity_connected' })
        .where('id', '=', employeeId)
        .execute(),
    );
    const system = { orgId, actorMemberId: null, requestId: null };
    expect(await withTenant(db, orgId, (trx) => continueOnboarding(trx, system, employeeId))).toBe(
      'permissions_configured',
    );
  });

  it('can use GitHub instead, with a token alone', async () => {
    const tokens = () =>
      withTenant(db, orgId, (trx) =>
        trx
          .selectFrom('platform.secrets')
          .select('id')
          .where('purpose', '=', 'tool:git_host')
          .execute(),
      );
    expect(await tokens()).toHaveLength(1);
    const saved = await call(admin, 'PUT', '/v1/integrations/git_host', {
      host: 'github',
      owner: '@Acme',
      repos: ['web'],
    });
    // The Bitbucket account is disconnected and its token deleted: it means nothing on GitHub.
    expect(await tokens()).toHaveLength(0);
    const after = await detail();
    expect(
      after.tools.connected.find((t: { kind: string }) => t.kind === 'git_host')?.status ?? 'none',
    ).not.toBe('connected');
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

  it('connects Figma: on for the organization once, then its own token', async () => {
    const before = await call(admin, 'POST', `/v1/employees/${employeeId}/tools/figma`, {
      api_token: 'figd_1234567890abcdef',
    });
    expect(before.statusCode).toBe(409);
    expect((await call(member, 'PUT', '/v1/integrations/figma', {})).statusCode).toBe(403);
    const on = await call(admin, 'PUT', '/v1/integrations/figma', {});
    expect(on.json().integration).toMatchObject({ kind: 'figma', site: 'www.figma.com' });
    const refused = await call(admin, 'POST', `/v1/employees/${employeeId}/tools/figma`, {
      api_token: 'figd_bad_1234567890',
    });
    expect(refused.statusCode).toBe(422);
    expect(refused.json().errors[0]).toMatchObject({ path: 'api_token' });
    const res = await call(admin, 'POST', `/v1/employees/${employeeId}/tools/figma`, {
      api_token: 'figd_1234567890abcdef',
    });
    expect(res.statusCode).toBe(201);
    expect(res.json().tool).toMatchObject({
      kind: 'figma',
      account_name: 'Nova Designs',
      answer_comments: false,
    });
  });

  it('lists the repositories its account can open, labelled, and sets up the chosen ones', async () => {
    // The GitHub account from the step before, in the Acme organization.
    const list = await call(admin, 'GET', `/v1/employees/${employeeId}/repos/available`);
    expect(list.statusCode).toBe(200);
    const repos = list.json().repos as {
      name: string;
      stack: unknown;
      outside_specialty: string | null;
    }[];
    expect(list.json()).toMatchObject({
      host: 'github',
      owner: 'Acme',
      specialty: { label: 'web frontends' },
    });
    expect(repos.find((r) => r.name === 'web')).toMatchObject({
      stack: { key: 'nextjs', label: 'Next.js' },
      outside_specialty: null,
    });
    expect(repos.find((r) => r.name === 'mobile')!.outside_specialty).toBe(
      "Flutter is outside this employee's specialty (web frontends)",
    );
    // One that could not be read is listed without a kind.
    expect(repos.find((r) => r.name === 'broken')).toMatchObject({
      stack: null,
      outside_specialty: null,
    });
    expect(
      (await call(admin, 'GET', `/v1/employees/${employeeId}/repos/web/branches`)).json(),
    ).toEqual({
      branches: ['main', 'stage'],
    });

    const choose = (cookie: string, body: object) =>
      call(cookie, 'PUT', `/v1/employees/${employeeId}/repos`, body);
    expect((await choose(member, { repos: [{ name: 'web' }] })).statusCode).toBe(403);
    const saved = await choose(admin, { repos: [{ name: 'web', branch: 'stage' }] });
    expect(saved.statusCode).toBe(200);
    const setup = saved.json().setups[0];
    expect(setup).toMatchObject({ repo: 'web', branch: 'stage', status: 'queued', keys: [] });
    expect(started).toEqual([setup.id]);
    const integration = (await call(admin, 'GET', '/v1/integrations'))
      .json()
      .integrations.find((i: { kind: string }) => i.kind === 'git_host');
    expect(integration.repos).toEqual(['web']);
    // Saving the same choice again starts nothing new.
    await choose(admin, { repos: [{ name: 'web', branch: 'stage' }] });
    expect(started).toHaveLength(1);

    // Keys: stored encrypted, the value never returned; saving one checks again.
    const value = 'very-secret-test-value-123';
    const key = await call(admin, 'PUT', `/v1/repo-setups/${setup.id}/keys`, {
      kind: 'env',
      name: 'NEXT_PUBLIC_API_URL',
      value,
      use: 'all',
    });
    expect(key.statusCode).toBe(200);
    expect(key.body).not.toContain(value);
    expect(key.json().setup.keys).toEqual([
      { name: 'NEXT_PUBLIC_API_URL', kind: 'env', use: 'all', updated_at: expect.any(String) },
    ]);
    expect(started).toHaveLength(2);
    expect((await call(admin, 'GET', '/v1/repo-setups')).body).not.toContain(value);
    const bad = await call(admin, 'PUT', `/v1/repo-setups/${setup.id}/keys`, {
      kind: 'env',
      name: 'PATH',
      value: 'x',
    });
    expect(bad.statusCode).toBe(422);
    expect(bad.json().errors[0].path).toBe('name');
    const badFile = await call(admin, 'PUT', `/v1/repo-setups/${setup.id}/keys`, {
      kind: 'file',
      name: '../etc/passwd',
      value: 'x',
    });
    expect(badFile.statusCode).toBe(422);
    expect(
      (
        await call(member, 'PUT', `/v1/repo-setups/${setup.id}/keys`, {
          kind: 'env',
          name: 'A',
          value: 'b',
        })
      ).statusCode,
    ).toBe(403);

    // Many settings at once, pasted as a .env file: each its own key, values never returned.
    const pasted = await call(admin, 'PUT', `/v1/repo-setups/${setup.id}/keys/env`, {
      text: 'NEXT_PUBLIC_API_URL=https://api.new.example\nexport SENTRY_DSN="dsn-value-123"\nPATH=/x\n',
      use: 'all',
    });
    expect(pasted.statusCode).toBe(200);
    expect(pasted.json()).toMatchObject({
      saved: ['NEXT_PUBLIC_API_URL', 'SENTRY_DSN'],
      replaced: ['NEXT_PUBLIC_API_URL'],
      skipped: [{ line: 3, name: 'PATH', reason: 'this name cannot be used' }],
    });
    expect(pasted.body).not.toContain('dsn-value-123');
    expect(pasted.body).not.toContain('api.new.example');
    expect(pasted.json().setup.keys.map((k: { name: string }) => k.name)).toEqual([
      'NEXT_PUBLIC_API_URL',
      'SENTRY_DSN',
    ]);
    expect(started).toHaveLength(3);
    const nothing = await call(admin, 'PUT', `/v1/repo-setups/${setup.id}/keys/env`, {
      text: '# only a comment',
    });
    expect(nothing.statusCode).toBe(422);
    await call(admin, 'DELETE', `/v1/repo-setups/${setup.id}/keys/SENTRY_DSN`);

    // The test user for screenshots: always "screenshot sign-in only", and only its two keys.
    const user = await call(admin, 'PUT', `/v1/repo-setups/${setup.id}/keys`, {
      kind: 'env',
      name: 'PREVIEW_USERNAME',
      value: 'qa@test.example',
      use: 'all',
    });
    expect(user.statusCode).toBe(200);
    expect(
      user.json().setup.keys.find((k: { name: string }) => k.name === 'PREVIEW_USERNAME').use,
    ).toBe('preview');
    const misuse = await call(admin, 'PUT', `/v1/repo-setups/${setup.id}/keys`, {
      kind: 'env',
      name: 'API_TOKEN',
      value: 'token-value-123',
      use: 'preview',
    });
    expect(misuse.statusCode).toBe(422);
    expect(misuse.json().errors[0].path).toBe('use');
    await call(admin, 'DELETE', `/v1/repo-setups/${setup.id}/keys/PREVIEW_USERNAME`);

    // Commands: checked like everything else.
    const badImage = await call(admin, 'PATCH', `/v1/repo-setups/${setup.id}`, {
      image: 'node; rm -rf /',
    });
    expect(badImage.statusCode).toBe(422);
    const changed = await call(admin, 'PATCH', `/v1/repo-setups/${setup.id}`, {
      install: 'npm ci',
      checks: ['npm run lint', ''],
    });
    expect(changed.json().setup.overrides).toEqual({ install: 'npm ci', checks: ['npm run lint'] });
    const badLogin = await call(admin, 'PATCH', `/v1/repo-setups/${setup.id}`, {
      previewLogin: 'https://evil.test/login',
    });
    expect(badLogin.statusCode).toBe(422);
    expect(badLogin.json().errors[0].path).toBe('previewLogin');
    const login = await call(admin, 'PATCH', `/v1/repo-setups/${setup.id}`, {
      preview: 'npm run dev',
      previewLogin: '/login',
    });
    expect(login.json().setup.overrides).toMatchObject({
      preview: 'npm run dev',
      previewLogin: '/login',
    });
    // Test services: chosen by an admin, only known ones, and back to worked out with null.
    const chosen = await call(admin, 'PATCH', `/v1/repo-setups/${setup.id}`, {
      services: ['postgres', 'redis', 'postgres'],
    });
    expect(chosen.json().setup.overrides.services).toEqual(['postgres', 'redis']);
    const unknown = await call(admin, 'PATCH', `/v1/repo-setups/${setup.id}`, {
      services: ['oracle'],
    });
    expect(unknown.statusCode).toBe(400);
    expect(unknown.json().errors[0].path).toMatch(/^services/);
    const auto = await call(admin, 'PATCH', `/v1/repo-setups/${setup.id}`, { services: null });
    expect(auto.json().setup.overrides.services).toBeUndefined();

    // Removing the key, then the repository, deletes the stored secrets.
    const storedKeys = () =>
      withTenant(db, orgId, (trx) =>
        trx
          .selectFrom('platform.secrets')
          .select('id')
          .where('purpose', 'like', 'repo:%')
          .execute(),
      );
    expect(await storedKeys()).toHaveLength(1);
    await call(admin, 'DELETE', `/v1/repo-setups/${setup.id}/keys/NEXT_PUBLIC_API_URL`);
    expect(await storedKeys()).toHaveLength(0);
    await call(admin, 'PUT', `/v1/repo-setups/${setup.id}/keys`, {
      kind: 'file',
      name: '.npmrc',
      value: 'a=b',
    });
    const cleared = await choose(admin, { repos: [] });
    expect(cleared.json().setups).toEqual([]);
    expect(await storedKeys()).toHaveLength(0);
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
    // GitHub (and Figma, from before) are left.
    expect((await detail()).tools.connected.map((t: { kind: string }) => t.kind)).toEqual([
      'figma',
      'git_host',
    ]);
    const left = await withTenant(db, orgId, (trx) =>
      trx.selectFrom('platform.secrets').select('id').where('purpose', '=', 'tool:jira').execute(),
    );
    expect(left).toEqual([]);
  });
});
