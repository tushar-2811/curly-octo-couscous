import { execFileSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Writable } from 'node:stream';
import { createDb, createMigrator, withTenant, type Member, type RepoSecret } from '@aiw/db';
import { createLogger } from '@aiw/logger';
import { SecretBox, storeSecret, type ActorContext } from '@aiw/platform';
import { hireEmployee, registerOrganization } from '@aiw/workforce';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  ContainerError,
  type ContainerRun,
  type ServiceRun,
  type WorkContainers,
  type WorkSession,
} from './container';
import { LocalSandbox, type CheckoutRequest, type Sandbox } from './sandbox';
import { checkRepoSetup, installHint, type SetupDeps } from './setup';

const url = process.env.TEST_DATABASE_URL;
const silent = createLogger({
  service: 'test',
  destination: new Writable({ write: (_c, _e, cb) => cb() }),
});
const gitEnv = { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' };
const sh = (cwd: string, ...args: string[]) =>
  execFileSync('git', args, { cwd, env: gitEnv }).toString().trim();

describe('install failure hints', () => {
  it('says what a failed install most likely needs', () => {
    expect(
      installHint(
        'npm error 401 Unauthorized - GET https://npm.pkg.github.com/@acme%2fui - unauthenticated',
      ),
    ).toContain('The package registry (npm.pkg.github.com) refused the credentials');
    expect(
      installHint(
        'npm error network request to https://prod-nexus.example.com/repository/x failed, reason: Client network socket disconnected',
      ),
    ).toContain('prod-nexus.example.com could not be reached from the container');
    expect(
      installHint(
        'npm error `npm ci` can only install packages when your package.json and package-lock.json are in sync',
      ),
    ).toContain('The lockfile does not match package.json');
    expect(installHint('git@bitbucket.org: Permission denied (publickey).')).toContain(
      'A git dependency could not be fetched',
    );
    expect(installHint('something odd')).toBe(
      'Installing the dependencies failed: see the output below.',
    );
  });
});

/** Clones the local test origins by repository name instead of Bitbucket. */
class OriginSandbox implements Sandbox {
  private readonly local = new LocalSandbox();
  /** Repositories whose push address goes nowhere, as with a read-only token. */
  readOnly = new Set<string>();
  constructor(private readonly origins: Record<string, string>) {}
  async checkout(request: CheckoutRequest) {
    const repo = /\/([^/]+)\.git$/.exec(request.publicUrl)![1]!;
    const c = await this.local.checkout({ ...request, cloneUrl: `file://${this.origins[repo]}` });
    // Pushes (and the push check) go to the local origin too, unless the test says no.
    if (!this.readOnly.has(repo)) {
      sh(c.dir, 'config', `url.file://${this.origins[repo]}.insteadOf`, request.cloneUrl);
    }
    return c;
  }
}

class FakeContainers implements WorkContainers {
  runs: (Omit<ContainerRun, 'env'> & {
    files: Record<string, string>;
    env: string | null;
    vars: string[];
  })[] = [];
  outcome: (run: ContainerRun) => { ok: boolean; output?: string } = () => ({ ok: true });
  async available() {
    return 'fake';
  }
  async prepare() {}
  /** Test services started, and which ones should fail to start. */
  services: ServiceRun[] = [];
  failService: string | null = null;
  async startService(_s: WorkSession, service: ServiceRun) {
    if (service.key === this.failService) {
      throw new ContainerError('failed', `${service.label} for the tests didn't start: it stopped`);
    }
    this.services.push(service);
    return {
      name: `svc-${service.key}`,
      logs: async () => '',
      stop: async () => undefined,
    };
  }
  async run(_s: WorkSession, run: ContainerRun) {
    this.runs.push({
      ...run,
      files: Object.fromEntries(
        (run.mounts ?? []).map((m) => [m.target, readFileSync(m.source, 'utf8')]),
      ),
      env: run.envFile ? readFileSync(run.envFile, 'utf8') : null,
      vars: run.env ?? [],
    });
    if (run.command === 'node /aiw/shoot.mjs') {
      // The browser: signs in when it was given a sign-in page, then one picture.
      const out = run.outputs![0]!.source;
      writeFileSync(join(out, 'shot-1.png'), 'png');
      const login = run.env?.some((e) => e.startsWith('AIW_LOGIN_PATH=')) ? { ok: true } : null;
      writeFileSync(
        join(out, 'results.json'),
        JSON.stringify({
          port: 3000,
          login,
          results: [{ page: '/', file: 'shot-1.png', finalPath: '/', status: 200 }],
        }),
      );
      return { ok: true, exitCode: 0, timedOut: false, output: '', durationMs: 3 };
    }
    const r = this.outcome(run);
    return {
      ok: r.ok,
      exitCode: r.ok ? 0 : 1,
      timedOut: false,
      output: r.output ?? '',
      durationMs: 3,
    };
  }
  /** Apps started for the screenshot preview, with the settings each could read. */
  started: { command: string; env: string | null }[] = [];
  async start(_s: WorkSession, run: ContainerRun) {
    this.started.push({
      command: run.command,
      env: run.envFile ? readFileSync(run.envFile, 'utf8') : null,
    });
    return { name: 'app-1', logs: async () => '', stop: async () => undefined };
  }
  async dispose() {}
}

describe.skipIf(!url)('repository setup checks', () => {
  const db = createDb({ connectionString: url ?? 'postgres://unused', logger: silent });
  const run = Date.now().toString(36);
  const domain = `setup-${run}.test`;
  const box = new SecretBox(randomBytes(32).toString('base64'));
  const origins: Record<string, string> = {};
  let ctx: ActorContext;
  let admin: Member;
  let nova: Member;
  let integrationId = '';
  let containers: FakeContainers;
  let sandbox: OriginSandbox;

  const deps = (): SetupDeps => ({
    db,
    secrets: box,
    sandbox,
    containers,
    logger: silent,
    specialtyOf: (role) =>
      role === 'frontend_engineer' ? { label: 'web frontends', stacks: ['nextjs', 'react'] } : null,
    stepTimeoutMs: 60_000,
  });

  function origin(name: string, files: Record<string, string>) {
    const dir = mkdtempSync(join(tmpdir(), `aiw-setup-${name}-`));
    sh(dir, 'init', '--quiet', '--initial-branch=main');
    for (const [f, t] of Object.entries(files)) writeFileSync(join(dir, f), t);
    sh(dir, 'add', '.');
    sh(dir, '-c', 'user.name=T', '-c', 'user.email=t@t', 'commit', '--quiet', '-m', 'first');
    origins[name] = dir;
  }

  async function setup(repo: string, secrets: RepoSecret[] = [], branch: string | null = null) {
    return withTenant(db, ctx.orgId, (trx) =>
      trx
        .insertInto('workforce.repo_setups')
        .values({
          org_id: ctx.orgId,
          integration_id: integrationId,
          repo,
          branch,
          checked_by: nova.id,
          secrets: JSON.stringify(secrets),
        })
        .returning('id')
        .executeTakeFirstOrThrow(),
    );
  }

  beforeAll(async () => {
    const up = await createMigrator(db as never).migrateToLatest();
    if (up.error) throw up.error;
    origin('web', {
      'package.json': JSON.stringify({
        dependencies: { next: '15', react: '19' },
        scripts: { lint: 'next lint', test: 'vitest run' },
      }),
      'package-lock.json': '{}',
      '.env.example': 'NEXT_PUBLIC_API_URL=\nexport SENTRY_DSN=\n# comment\n',
      '.npmrc': '@acme:registry=https://npm.internal.example/\n',
    });
    origin('app', { 'pubspec.yaml': 'name: app\n' });
    sandbox = new OriginSandbox(origins);
    const reg = await registerOrganization(db, {
      subject: `test:setup-${run}`,
      email: `owner@${domain}`,
      displayName: 'Owner',
      orgName: 'Setup Co',
      domain,
      requestId: 'req-setup',
    });
    admin = reg.member;
    ctx = { orgId: reg.organization.id, actorMemberId: admin.id, requestId: 'req-test' };
    nova = await withTenant(db, ctx.orgId, (trx) =>
      hireEmployee(trx, ctx, admin, {
        displayName: 'Nova',
        roleKey: 'frontend_engineer',
        title: null,
        orgUnitId: null,
        managerId: null,
        instructions: '',
        email: `nova@${domain}`,
      }),
    );
    await withTenant(db, ctx.orgId, async (trx) => {
      const integration = await trx
        .insertInto('workforce.integrations')
        .values({
          org_id: ctx.orgId,
          kind: 'git_host',
          base_url: 'https://bitbucket.org',
          settings: JSON.stringify({ host: 'bitbucket', owner: 'htds', repos: ['web', 'app'] }),
          created_by: admin.id,
          created_at: new Date(),
          updated_at: new Date(),
        })
        .returningAll()
        .executeTakeFirstOrThrow();
      integrationId = integration.id;
      const ref = await storeSecret(trx, box, ctx.orgId, 'tool:git_host', 'bb-token-123456');
      await trx
        .insertInto('workforce.employee_tools')
        .values({
          org_id: ctx.orgId,
          member_id: nova.id,
          integration_id: integration.id,
          kind: 'git_host',
          account_id: 'acc',
          account_name: 'Nova',
          account_email: `nova@${domain}`,
          credential_ref: ref,
          last_verified_at: new Date(),
          last_error: null,
          created_by: admin.id,
          created_at: new Date(),
          updated_at: new Date(),
        })
        .execute();
    });
  });
  afterAll(async () => {
    for (const d of Object.values(origins)) rmSync(d, { recursive: true, force: true });
    await db.destroy();
  });

  it('says a failed install needs setup, with what is missing and no secrets in the output', async () => {
    containers = new FakeContainers();
    containers.outcome = (r) =>
      r.network
        ? {
            ok: false,
            output:
              'npm error network request to https://npm.internal.example/@acme%2fui failed, reason: ECONNRESET',
          }
        : { ok: true };
    const { id } = await setup('web');
    const row = await checkRepoSetup(deps(), { orgId: ctx.orgId, setupId: id });
    expect(row).toMatchObject({
      status: 'needs_setup',
      stack_key: 'nextjs',
      stack_label: 'Next.js',
    });
    expect(row.build).toMatchObject({ install: 'npm ci --no-audit --no-fund' });
    expect(row.findings[0]).toMatchObject({ level: 'error', code: 'install_failed' });
    expect(row.findings[0]!.message).toContain('npm.internal.example could not be reached');
    expect(row.findings.find((f) => f.code === 'env_example')).toMatchObject({
      level: 'warning',
      keys: ['NEXT_PUBLIC_API_URL', 'SENTRY_DSN'],
    });
    expect(row.findings.find((f) => f.code === 'private_registry')?.keys).toEqual(['.npmrc']);
    // Nothing else ran after the failed install.
    expect(containers.runs).toHaveLength(1);
    expect(row.results[0]).toMatchObject({ name: 'install', ok: false });
  });

  it('is ready once the keys are added: each used only where it is meant for, and scrubbed', async () => {
    containers = new FakeContainers();
    const token = 'npm_registry_token_abcdef';
    containers.outcome = (r) =>
      r.command === 'npm run test' ? { ok: false, output: `fail with ${token}?` } : { ok: true };
    const keys = await withTenant(db, ctx.orgId, async (trx) => [
      {
        name: '.npmrc',
        kind: 'file' as const,
        use: 'install' as const,
        ref: await storeSecret(
          trx,
          box,
          ctx.orgId,
          'repo:file',
          `//npm.internal.example/:_authToken=${token}\n`,
        ),
        updated_at: '',
      },
      {
        name: 'NEXT_PUBLIC_API_URL',
        kind: 'env' as const,
        use: 'all' as const,
        ref: await storeSecret(trx, box, ctx.orgId, 'repo:env', 'https://api.test.example'),
        updated_at: '',
      },
    ]);
    await withTenant(db, ctx.orgId, (trx) =>
      trx.deleteFrom('workforce.repo_setups').where('repo', '=', 'web').execute(),
    );
    const { id } = await setup('web', keys);
    const row = await checkRepoSetup(deps(), { orgId: ctx.orgId, setupId: id });
    expect(row.status).toBe('ready');
    const [install, lint, test] = containers.runs;
    expect(install!.files['.npmrc']).toContain(`_authToken=${token}`);
    expect(install!.files['.npmrc']).toContain('replace-registry-host=always');
    expect(install!.env).toContain('NEXT_PUBLIC_API_URL=https://api.test.example');
    expect(lint!.network).toBe(false);
    expect(lint!.files['.npmrc']).toBeUndefined();
    expect(lint!.env).toContain('NEXT_PUBLIC_API_URL=');
    // A check that already fails is reported, not blocking; its output never shows the token.
    expect(row.findings[0]).toMatchObject({ level: 'warning', code: 'checks_fail' });
    expect(row.results.find((r) => r.name === 'test')!.output).toBe('fail with ***?');
    expect(test).toBeDefined();
    // Only what is still missing is asked for.
    expect(row.findings.find((f) => f.code === 'env_example')?.keys).toEqual(['SENTRY_DSN']);
    expect(row.findings.some((f) => f.code === 'private_registry')).toBe(false);
  });

  it('runs the checks with the test databases, and needs setup when one does not start', async () => {
    const withServices = async () => {
      await withTenant(db, ctx.orgId, (trx) =>
        trx.deleteFrom('workforce.repo_setups').where('repo', '=', 'web').execute(),
      );
      const { id } = await setup('web');
      await withTenant(db, ctx.orgId, (trx) =>
        trx
          .updateTable('workforce.repo_setups')
          .set({ overrides: JSON.stringify({ services: ['postgres'] }) })
          .where('id', '=', id)
          .execute(),
      );
      return id;
    };
    containers = new FakeContainers();
    const id = await withServices();
    const row = await checkRepoSetup(deps(), { orgId: ctx.orgId, setupId: id });
    expect(containers.services.map((x) => x.key)).toEqual(['postgres']);
    const checks = containers.runs.filter((r) => !r.network && r.command !== 'node /aiw/shoot.mjs');
    expect(checks.length).toBeGreaterThan(0);
    for (const c of checks) {
      expect(c.joinNetworkOf).toBe('svc-postgres');
      expect(c.vars).toContain('PGHOST=127.0.0.1');
    }
    expect(row.findings.find((f) => f.code === 'services')?.message).toBe(
      'The tests get a throwaway Postgres 16. Change this under Test services.',
    );
    expect(row.build?.services).toEqual([{ kind: 'postgres', label: 'Postgres 16', from: null }]);

    containers = new FakeContainers();
    containers.failService = 'postgres';
    const failing = await withServices();
    const broken = await checkRepoSetup(deps(), { orgId: ctx.orgId, setupId: failing });
    expect(broken.status).toBe('needs_setup');
    expect(broken.findings[0]).toMatchObject({ level: 'error', code: 'service_failed' });
    expect(broken.findings[0]!.message).toContain("Postgres 16 for the tests didn't start");
    // Nothing was checked without the database the tests need.
    expect(containers.runs.filter((r) => !r.network)).toEqual([]);
  });

  it('tries serving the app for screenshots, signing in as the test user, whose keys reach only the browser', async () => {
    containers = new FakeContainers();
    const password = 'test-user-password-123';
    const keys = await withTenant(db, ctx.orgId, async (trx) => [
      {
        name: 'NEXT_PUBLIC_API_URL',
        kind: 'env' as const,
        use: 'all' as const,
        ref: await storeSecret(trx, box, ctx.orgId, 'repo:env', 'https://api.test.example'),
        updated_at: '',
      },
      {
        name: 'PREVIEW_USERNAME',
        kind: 'env' as const,
        use: 'preview' as const,
        ref: await storeSecret(trx, box, ctx.orgId, 'repo:env', 'qa@test.example'),
        updated_at: '',
      },
      {
        name: 'PREVIEW_PASSWORD',
        kind: 'env' as const,
        use: 'preview' as const,
        ref: await storeSecret(trx, box, ctx.orgId, 'repo:env', password),
        updated_at: '',
      },
    ]);
    await withTenant(db, ctx.orgId, (trx) =>
      trx.deleteFrom('workforce.repo_setups').where('repo', '=', 'web').execute(),
    );
    const { id } = await setup('web', keys);
    await withTenant(db, ctx.orgId, (trx) =>
      trx
        .updateTable('workforce.repo_setups')
        .set({ overrides: JSON.stringify({ preview: 'npm run dev', previewLogin: '/login' }) })
        .where('id', '=', id)
        .execute(),
    );
    const evidence = { image: 'mcr.microsoft.com/playwright:v1.49.1-noble', playwright: '1.49.1' };
    const row = await checkRepoSetup({ ...deps(), evidence }, { orgId: ctx.orgId, setupId: id });
    expect(row.status).toBe('ready');
    expect(row.findings).toContainEqual({
      level: 'info',
      code: 'preview_ok',
      message: 'Screenshots work: the app starts with npm run dev and the test user signs in.',
    });
    // The app gets the project's settings, never the test user.
    expect(containers.started[0]!.command).toBe('npm run dev');
    expect(containers.started[0]!.env).toContain('NEXT_PUBLIC_API_URL=');
    expect(containers.started[0]!.env).not.toContain('PREVIEW_');
    // Neither do the install and the checks.
    for (const r of containers.runs.filter((x) => x.image !== evidence.image)) {
      expect(r.env ?? '').not.toContain(password);
    }
    // Only the browser signs in with it.
    const browser = containers.runs.find((r) => r.command === 'node /aiw/shoot.mjs')!;
    expect(browser.env).toContain(`PREVIEW_PASSWORD=${password}`);
    expect(browser.env).toContain('PREVIEW_USERNAME=qa@test.example');
    expect(JSON.stringify(row)).not.toContain(password);

    // A sign-in page without a test user: said, not blocking.
    await withTenant(db, ctx.orgId, (trx) =>
      trx
        .updateTable('workforce.repo_setups')
        .set({ secrets: JSON.stringify(keys.slice(0, 1)) })
        .where('id', '=', id)
        .execute(),
    );
    containers = new FakeContainers();
    const again = await checkRepoSetup({ ...deps(), evidence }, { orgId: ctx.orgId, setupId: id });
    expect(again.status).toBe('ready');
    expect(again.findings.map((f) => f.code)).toEqual(
      expect.arrayContaining(['preview_user_missing', 'preview_ok']),
    );
  });

  it('needs setup when the account may read the repository but not push to it', async () => {
    containers = new FakeContainers();
    sandbox.readOnly.add('web');
    try {
      const web = await withTenant(db, ctx.orgId, (trx) =>
        trx
          .selectFrom('workforce.repo_setups')
          .select('id')
          .where('repo', '=', 'web')
          .executeTakeFirstOrThrow(),
      );
      const row = await checkRepoSetup(deps(), { orgId: ctx.orgId, setupId: web.id });
      expect(row.status).toBe('needs_setup');
      expect(row.findings[0]).toMatchObject({ level: 'error', code: 'cannot_push' });
      // Nothing was installed or run: the check stops before.
      expect(containers.runs).toEqual([]);
    } finally {
      sandbox.readOnly.delete('web');
    }
  });

  it('stops at once for a project outside the specialty, and for a missing branch', async () => {
    containers = new FakeContainers();
    const flutter = await setup('app');
    const row = await checkRepoSetup(deps(), { orgId: ctx.orgId, setupId: flutter.id });
    expect(row).toMatchObject({ status: 'unsupported', stack_label: 'Flutter' });
    expect(row.findings[0]!.message).toContain("Flutter is outside this employee's specialty");
    expect(containers.runs).toEqual([]);

    await withTenant(db, ctx.orgId, (trx) =>
      trx
        .updateTable('workforce.repo_setups')
        .set({ branch: 'nope' })
        .where('repo', '=', 'web')
        .execute(),
    );
    const web = await withTenant(db, ctx.orgId, (trx) =>
      trx
        .selectFrom('workforce.repo_setups')
        .select('id')
        .where('repo', '=', 'web')
        .executeTakeFirstOrThrow(),
    );
    const missing = await checkRepoSetup(deps(), { orgId: ctx.orgId, setupId: web.id });
    expect(missing.status).toBe('needs_setup');
    expect(missing.findings[0]).toMatchObject({ code: 'branch_missing' });
  });
});
