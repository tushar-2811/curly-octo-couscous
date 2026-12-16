import { mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { startServices, type StartedServices } from './services';
import { listOf } from '../voice/house';
import { join } from 'node:path';
import {
  withTenant,
  type Database,
  type Kysely,
  type RepoSecret,
  type RepoSetup,
  type SetupFinding,
  type WorkCheck,
} from '@aiw/db';
import type { Logger } from '@aiw/logger';
import { readSecret, recordChange, type SecretBox } from '@aiw/platform';
import { resolveBuild } from './build';
import {
  previewCommand,
  scriptRunner,
  takeScreenshots,
  type EvidenceResult,
  type EvidenceSettings,
} from './evidence';
import { canPush, pushHint } from './git';
import { ContainerError, type ContainerRun, type WorkContainers } from './container';
import { roleKit } from './kits';
import { cloneUrls, codeAccountFor, type CodeAccount } from './questions';
import { SandboxError, type Sandbox } from './sandbox';
import { detectStack, outsideSpecialty, WEB_FRONTEND_STACKS, type Specialty } from './stack';

/**
 * Repository setup: before an AI employee works in a repository, a setup check finds out what
 * kind of project it is (and whether it is in the employee's specialty), how it installs and
 * checks, what it still needs, and tries it in a container, as ticket work will. Admins then
 * add only the keys it asks for. Ticket work starts only in a repository whose setup is ready.
 *
 * Keys (environment values, secret files) are decrypted only for the step they are meant for,
 * written outside the checkout, mounted read-only, scrubbed from every output, never given to
 * the coding agent and never committed.
 */

export interface SetupDeps {
  db: Kysely<Database>;
  secrets: SecretBox;
  sandbox: Sandbox;
  containers: WorkContainers;
  logger: Logger;
  /** The specialty of a role (its template's stacks); null: any project. */
  specialtyOf: (roleKey: string) => Specialty | null;
  /** Time limit for the install, and for one check. */
  stepTimeoutMs: number;
  /** Dev evidence settings: web frontends also try serving the app for screenshots. */
  evidence?: EvidenceSettings | null;
}

/** The repository's setup, or null when it was never added. */
export async function repoSetupFor(
  db: Kysely<Database>,
  orgId: string,
  repo: string,
): Promise<RepoSetup | null> {
  return (
    (await withTenant(db, orgId, (trx) =>
      trx
        .selectFrom('workforce.repo_setups')
        .selectAll()
        .where('repo', '=', repo)
        .executeTakeFirst(),
    )) ?? null
  );
}

export interface StepKeys {
  mounts: NonNullable<ContainerRun['mounts']>;
  envFile?: string;
  /** Values to blank out of any output. */
  scrub: string[];
  /** Secret file paths: never committed. */
  files: string[];
  cleanup(): Promise<void>;
}

const HOSTS: Record<string, { site: string; user: string }> = {
  bitbucket: { site: 'bitbucket.org', user: 'x-bitbucket-api-token-auth' },
  github: { site: 'github.com', user: 'x-access-token' },
};

/**
 * The keys for one step, written to a private folder outside the checkout. For the install,
 * git dependencies on the code host (git@bitbucket.org:…) are fetched with the employee's own
 * account, when the project has any.
 */
export async function keysForStep(
  deps: { db: Kysely<Database>; secrets: SecretBox },
  input: {
    orgId: string;
    secrets: RepoSecret[];
    /** "preview": only the test user's keys, for the screenshot browser. */
    step: 'install' | 'checks' | 'preview';
    home: string;
    account?: CodeAccount;
    gitDependencies?: boolean;
  },
): Promise<StepKeys> {
  const dir = join(input.home, `keys-${input.step}-${Date.now().toString(36)}`);
  await mkdir(dir, { recursive: true, mode: 0o700 });
  // Every key is decrypted for scrubbing (an install-only token can still leak into a later
  // step's output); only the step's own keys are mounted.
  const all = await withTenant(deps.db, input.orgId, async (trx) => {
    const out: { secret: RepoSecret; value: string }[] = [];
    for (const secret of input.secrets) {
      const value = await readSecret(trx, deps.secrets, secret.ref);
      if (value !== null) out.push({ secret, value });
    }
    return out;
  });
  // The test user's keys go to the screenshot browser alone; everything else never sees them.
  const values = all.filter((v) =>
    input.step === 'preview'
      ? v.secret.use === 'preview'
      : v.secret.use !== 'preview' && (input.step === 'install' || v.secret.use === 'all'),
  );
  const mounts: StepKeys['mounts'] = [];
  const scrub: string[] = all.flatMap(({ secret, value }) =>
    secret.kind === 'env' ? [value] : secretValuesIn(value),
  );
  const env: string[] = [];
  let n = 0;
  for (const { secret, value } of values) {
    if (secret.kind === 'env') {
      env.push(`${secret.name}=${value}`);
      continue;
    }
    // npm reads the repository's .npmrc first: tell it to use the registries named here even
    // when the lockfile pins another registry's addresses.
    const text =
      secret.name.endsWith('.npmrc') && !/^\s*replace-registry-host\s*=/m.test(value)
        ? `${value.trimEnd()}\nreplace-registry-host=always\n`
        : value;
    const source = join(dir, `file-${++n}`);
    await writeFile(source, text, { mode: 0o600 });
    mounts.push({ source, target: secret.name });
  }
  if (input.step === 'install' && input.account && input.gitDependencies) {
    const h = HOSTS[input.account.host]!;
    const auth = `https://${h.user}:${encodeURIComponent(input.account.token)}@${h.site}/`;
    const source = join(dir, 'gitconfig');
    await writeFile(
      source,
      `[url "${auth}"]\n\tinsteadOf = git@${h.site}:\n\tinsteadOf = ssh://git@${h.site}/\n\tinsteadOf = https://${h.site}/\n`,
      { mode: 0o600 },
    );
    mounts.push({ source, target: '/run/aiw/gitconfig' });
    env.push('GIT_CONFIG_GLOBAL=/run/aiw/gitconfig');
    scrub.push(input.account.token, encodeURIComponent(input.account.token));
  }
  let envFile: string | undefined;
  if (env.length > 0) {
    envFile = join(dir, 'env');
    await writeFile(envFile, `${env.join('\n')}\n`, { mode: 0o600 });
  }
  return {
    mounts,
    ...(envFile ? { envFile } : {}),
    scrub: [...new Set(scrub.filter((s) => s.length >= 6))],
    files: values.filter((v) => v.secret.kind === 'file').map((v) => v.secret.name),
    cleanup: () => rm(dir, { recursive: true, force: true }),
  };
}

/** Token-like values in a secret file (.npmrc auth lines, KEY=value lines). */
function secretValuesIn(text: string): string[] {
  return text
    .split('\n')
    .map(
      (l) =>
        /(?:_authToken|_auth|_password|token|secret|key|password)\s*[=:]\s*["']?([^"'\s]+)/i.exec(
          l,
        )?.[1],
    )
    .filter((v): v is string => Boolean(v && v.length >= 6));
}

export const scrubAll = (text: string, secrets: string[]) =>
  secrets.reduce((t, s) => t.split(s).join('***'), text);

/** Whether the project fetches git dependencies from the code host (needs its account). */
export async function hasHostGitDependencies(dir: string, host: string): Promise<boolean> {
  const site = HOSTS[host]?.site;
  if (!site) return false;
  for (const f of ['package.json', 'package-lock.json', 'yarn.lock', 'pnpm-lock.yaml']) {
    const text = await readFile(join(dir, f), 'utf8').catch(() => '');
    if (new RegExp(`git(\\+ssh)?(:\\/\\/|@)[^"'\\s]*${site.replace('.', '\\.')}`).test(text)) {
      return true;
    }
  }
  return false;
}

/** What a failed install most likely needs, in plain words. */
export function installHint(output: string): string {
  const host = /(?:request to|GET|fetch(?:ing)?)\s+https?:\/\/([^/\s]+)/i.exec(output)?.[1];
  if (/E401|401 Unauthorized|unauthenticated|E403|403 Forbidden/i.test(output)) {
    return `The package registry${host ? ` (${host})` : ''} refused the credentials: add or fix the .npmrc key with a valid read token.`;
  }
  if (/ECONNRESET|ETIMEDOUT|ENOTFOUND|EAI_AGAIN|ECONNREFUSED|socket disconnected/i.test(output)) {
    return `${host ?? 'A package server'} could not be reached from the container: it may be on a private network. Point the .npmrc key at a registry reachable from the internet.`;
  }
  if (
    /can only install packages when your package\.json and package-lock\.json|lock ?file.*(out of (date|sync)|not up to date)|frozen-lockfile/i.test(
      output,
    )
  ) {
    return 'The lockfile does not match package.json on this branch: fix the lockfile in the repository, or set the install command to "npm install --no-audit --no-fund --no-package-lock".';
  }
  if (
    /Permission denied \(publickey\)|Host key verification failed|Could not read from remote repository/i.test(
      output,
    )
  ) {
    return "A git dependency could not be fetched: give the employee's code host account read access to it.";
  }
  if (/E404|404 Not Found/i.test(output)) {
    return `A package was not found${host ? ` on ${host}` : ''}: it may be private (add an .npmrc key) or the version may not exist.`;
  }
  return 'Installing the dependencies failed: see the output below.';
}

const ENV_EXAMPLES = ['.env.example', '.env.sample', '.env.local.example', '.env.template'];

/** What the checkout suggests it needs, before anything runs. */
async function lookAround(dir: string, secrets: RepoSecret[]): Promise<SetupFinding[]> {
  const findings: SetupFinding[] = [];
  const have = new Set(secrets.map((s) => s.name));
  for (const f of ENV_EXAMPLES) {
    const text = await readFile(join(dir, f), 'utf8').catch(() => null);
    if (text === null) continue;
    const names = [
      ...new Set(
        text
          .split('\n')
          .map((l) => /^\s*(?:export\s+)?([A-Z][A-Z0-9_]{1,80})\s*=/.exec(l)?.[1])
          .filter((n): n is string => Boolean(n)),
      ),
    ];
    const missing = names.filter((n) => !have.has(n));
    if (missing.length > 0 && !have.has('.env') && !have.has('.env.local')) {
      findings.push({
        level: 'warning',
        code: 'env_example',
        message: `${f} lists ${missing.length} setting${missing.length === 1 ? '' : 's'}. Add the ones the build or tests need as keys (only values safe for a test environment).`,
        keys: missing.slice(0, 40),
      });
    }
    break;
  }
  const npmrc = await readFile(join(dir, '.npmrc'), 'utf8').catch(() => null);
  if (npmrc) {
    const hosts = [
      ...new Set(
        [...npmrc.matchAll(/registry\s*=\s*https?:\/\/([^/\s]+)/gi)]
          .map((m) => m[1]!)
          .filter((h) => h !== 'registry.npmjs.org' && h !== 'registry.yarnpkg.com'),
      ),
    ];
    if (hosts.length > 0 && !have.has('.npmrc')) {
      findings.push({
        level: 'warning',
        code: 'private_registry',
        message: `The repository's .npmrc uses ${hosts.join(', ')}. If that registry is private or on a private network, add an .npmrc key that reaches it.`,
        keys: ['.npmrc'],
      });
    }
  }
  const pkg = await readFile(join(dir, 'package.json'), 'utf8').catch(() => null);
  if (pkg) {
    const locks = ['package-lock.json', 'yarn.lock', 'pnpm-lock.yaml'];
    const found = await Promise.all(
      locks.map((l) =>
        readFile(join(dir, l)).then(
          () => true,
          () => false,
        ),
      ),
    );
    if (!found.some(Boolean)) {
      findings.push({
        level: 'warning',
        code: 'no_lockfile',
        message: 'There is no lockfile, so dependency versions can differ from what the team uses.',
      });
    }
  }
  return findings;
}

/** Run a setup check to its end. Never throws for expected failures: they become findings. */
export async function checkRepoSetup(
  deps: SetupDeps,
  input: { orgId: string; setupId: string },
): Promise<RepoSetup> {
  const log = deps.logger.child({ setup_id: input.setupId, component: 'repo-setup' });
  const started = performance.now();
  const setup = await withTenant(deps.db, input.orgId, (trx) =>
    trx
      .selectFrom('workforce.repo_setups')
      .selectAll()
      .where('id', '=', input.setupId)
      .executeTakeFirst(),
  );
  if (!setup) throw new Error(`Repository setup ${input.setupId} not found`);
  const save = (values: Record<string, unknown>) =>
    withTenant(deps.db, input.orgId, (trx) =>
      trx
        .updateTable('workforce.repo_setups')
        .set({ ...values, updated_at: new Date() })
        .where('id', '=', input.setupId)
        .returningAll()
        .executeTakeFirstOrThrow(),
    );
  await save({ status: 'checking', error: null });
  log.info({ repo: setup.repo, branch: setup.branch }, 'repository setup check started');

  const finish = async (
    status: RepoSetup['status'],
    values: Record<string, unknown>,
  ): Promise<RepoSetup> => {
    const duration = Math.round(performance.now() - started);
    const row = await save({
      status,
      ...values,
      duration_ms: duration,
      checked_at: new Date(),
    });
    log.info({ repo: setup.repo, status, duration_ms: duration }, 'repository setup checked');
    await withTenant(deps.db, input.orgId, (trx) =>
      recordChange(
        trx,
        { orgId: input.orgId, actorMemberId: setup.checked_by, requestId: null },
        {
          action: 'repo.checked',
          resourceType: 'repo_setup',
          resourceId: setup.id,
          details: { repo: setup.repo, status, stack: row.stack_label },
        },
      ),
    ).catch((err: unknown) => log.error({ err }, 'could not audit the setup check'));
    return row;
  };

  const employee = setup.checked_by
    ? await withTenant(deps.db, input.orgId, (trx) =>
        trx
          .selectFrom('workforce.members as m')
          .innerJoin('workforce.ai_profiles as p', 'p.member_id', 'm.id')
          .select(['m.id', 'p.role_key'])
          .where('m.id', '=', setup.checked_by!)
          .executeTakeFirst(),
      )
    : undefined;
  const account = employee ? await codeAccountFor(deps, input.orgId, employee.id) : null;
  if (!employee || !account) {
    return finish('failed', {
      error: 'No AI employee with a connected code host account can check this repository.',
      findings: JSON.stringify([]),
    });
  }

  const session = {
    id: `setup${input.setupId.replace(/-/g, '').slice(-12)}`,
    orgId: input.orgId,
    image: '',
  };
  let checkout: Awaited<ReturnType<Sandbox['checkout']>> | null = null;
  try {
    checkout = await deps.sandbox.checkout({
      ...cloneUrls(account, setup.repo),
      branches: setup.branch ? [setup.branch] : [],
      timeoutMs: 180_000,
    });
    // Ticket work ends in a push: check the account may push, before anything else.
    const urls = cloneUrls(account, setup.repo);
    const push = await canPush(checkout.dir, checkout.home, {
      pushUrl: urls.cloneUrl,
      secrets: urls.secrets,
    });
    if (!push.ok) {
      log.warn({ detail: push.detail }, 'the account may not push to the repository');
      return await finish('needs_setup', {
        findings: JSON.stringify([
          {
            level: 'error',
            code: 'cannot_push',
            message: `${pushHint(push.detail, account.host).replace(/^./, (c) => c.toUpperCase())}. Then check again.`,
          },
        ]),
        results: JSON.stringify([]),
      });
    }
    if (setup.branch && checkout.branch !== setup.branch) {
      return await finish('needs_setup', {
        findings: JSON.stringify([
          {
            level: 'error',
            code: 'branch_missing',
            message: `The branch "${setup.branch}" does not exist. Choose another branch.`,
          },
        ]),
        results: JSON.stringify([]),
      });
    }
    const { readdir } = await import('node:fs/promises');
    const files = await readdir(checkout.dir);
    const packageJson = await readFile(join(checkout.dir, 'package.json'), 'utf8').catch(
      () => null,
    );
    const stack = detectStack({ files, packageJson });
    if (stack.key === 'unknown') {
      return await finish('needs_setup', {
        stack_key: stack.key,
        stack_label: stack.label,
        findings: JSON.stringify([
          {
            level: 'error',
            code: 'unknown_stack',
            message: `The ${setup.branch ?? 'main'} branch does not look like a project (no package.json). Choose the branch the code is on.`,
          },
        ]),
        results: JSON.stringify([]),
      });
    }
    const outside = outsideSpecialty(stack, deps.specialtyOf(employee.role_key));
    if (outside) {
      return await finish('unsupported', {
        stack_key: stack.key,
        stack_label: stack.label,
        findings: JSON.stringify([
          { level: 'error', code: 'outside_specialty', message: `${outside}.` },
        ]),
        results: JSON.stringify([]),
      });
    }

    const build = await resolveBuild(checkout.dir, setup.overrides);
    session.image = build.image;
    const findings: SetupFinding[] = [
      ...build.notes.map((n) => ({ level: 'warning' as const, code: 'build_note', message: n })),
      ...(await lookAround(checkout.dir, setup.secrets)),
    ];
    const gitDependencies = await hasHostGitDependencies(checkout.dir, account.host);
    if (gitDependencies) {
      findings.push({
        level: 'info',
        code: 'git_dependencies',
        message: `Some dependencies come from ${account.host === 'github' ? 'GitHub' : 'Bitbucket'} repositories: they are fetched with the employee's own account while installing.`,
      });
    }
    const results: WorkCheck[] = [];
    await deps.containers.prepare(session);
    if (build.install) {
      const keys = await keysForStep(deps, {
        orgId: input.orgId,
        secrets: setup.secrets,
        step: 'install',
        home: checkout.home,
        account,
        gitDependencies,
      });
      let r;
      try {
        r = await deps.containers.run(session, {
          dir: checkout.dir,
          image: build.image,
          command: build.install,
          network: true,
          timeoutMs: deps.stepTimeoutMs,
          mounts: keys.mounts,
          ...(keys.envFile ? { envFile: keys.envFile } : {}),
        });
      } finally {
        await keys.cleanup();
      }
      const output = scrubAll(r.output, keys.scrub).slice(-3000);
      results.push({
        name: 'install',
        command: build.install,
        ok: r.ok,
        ...(r.ok ? {} : { output }),
        duration_ms: r.durationMs,
      });
      if (!r.ok) {
        findings.unshift({
          level: 'error',
          code: 'install_failed',
          message: r.timedOut ? 'Installing the dependencies took too long.' : installHint(output),
        });
        return await finish('needs_setup', {
          stack_key: stack.key,
          stack_label: stack.label,
          build: JSON.stringify(build),
          findings: JSON.stringify(findings),
          results: JSON.stringify(results),
        });
      }
    }
    if (build.checks.length === 0) {
      findings.unshift({
        level: 'error',
        code: 'no_checks',
        message:
          'There is nothing to check a change with (no lint, typecheck, test or build script). Add at least one check command.',
      });
    } else {
      // Test databases next to the checks, as ticket work will have them.
      let services: StartedServices | null = null;
      try {
        services = await startServices(deps.containers, session, build);
        if (build.services.length > 0) {
          findings.push({
            level: 'info',
            code: 'services',
            message: `The tests get a throwaway ${listOf(build.services.map((x) => x.label))}${
              build.services.some((x) => x.from)
                ? ` (found in ${build.services
                    .map((x) => x.from)
                    .filter(Boolean)
                    .join(', ')})`
                : ''
            }. Change this under Test services.`,
          });
        }
      } catch (err) {
        if (!(err instanceof ContainerError) || err.code !== 'failed') throw err;
        log.warn({ err }, 'test services did not start');
        findings.unshift({
          level: 'error',
          code: 'service_failed',
          message: `${err.message.replace(/\.$/, '')}. Turn it off under Test services if the tests don't need it.`,
        });
      }
      const keys = await keysForStep(deps, {
        orgId: input.orgId,
        secrets: setup.secrets,
        step: 'checks',
        home: checkout.home,
      });
      try {
        for (const c of services ? build.checks : []) {
          const r = await deps.containers.run(session, {
            dir: checkout.dir,
            image: build.image,
            command: c.command,
            network: false,
            timeoutMs: deps.stepTimeoutMs,
            mounts: keys.mounts,
            ...(keys.envFile ? { envFile: keys.envFile } : {}),
            ...(services?.network ? { joinNetworkOf: services.network, env: services.env } : {}),
          });
          results.push({
            name: c.name,
            command: c.command,
            ok: r.ok,
            ...(r.ok ? {} : { output: scrubAll(r.output, keys.scrub).slice(-3000) }),
            duration_ms: r.durationMs,
          });
        }
      } finally {
        await keys.cleanup();
      }
      const failing = results.filter((x) => x.name !== 'install' && !x.ok);
      if (!services) {
        // The services did not start: the finding above says so, and nothing was checked.
      } else if (failing.length === results.filter((x) => x.name !== 'install').length) {
        findings.unshift({
          level: 'error',
          code: 'checks_all_fail',
          message: `Every check already fails on this branch (${failing.map((x) => x.name).join(', ')}), so a change could not be checked. Fix them in the repository, change the commands, or add the keys they need.`,
        });
      } else if (failing.length > 0) {
        findings.unshift({
          level: 'warning',
          code: 'checks_fail',
          message: `${failing.map((x) => x.name).join(', ')} already fail${failing.length === 1 ? 's' : ''} on this branch: ticket work will not require ${failing.length === 1 ? 'it' : 'them'}.`,
        });
      }
    }
    // Web frontends: try serving the app and taking a screenshot, as ticket work will for the
    // dev evidence. Only advice: a problem here never blocks ticket work. Skipped when nobody
    // working in the repository takes screenshots (a backend engineer posts a report instead).
    if (
      deps.evidence &&
      WEB_FRONTEND_STACKS.has(stack.key) &&
      (await screenshotsWanted(deps, input.orgId, setup.repo, employee.role_key)) &&
      !findings.some((f) => f.level === 'error')
    ) {
      findings.push(
        ...(await tryPreview(deps, { setup, session, checkout, build, orgId: input.orgId, log })),
      );
    }
    const blocked = findings.some((f) => f.level === 'error');
    return await finish(blocked ? 'needs_setup' : 'ready', {
      stack_key: stack.key,
      stack_label: stack.label,
      build: JSON.stringify(build),
      findings: JSON.stringify(findings),
      results: JSON.stringify(results),
    });
  } catch (err) {
    const code =
      err instanceof SandboxError || err instanceof ContainerError ? err.code : 'unknown';
    log.error({ err, code, repo: setup.repo }, 'repository setup check failed');
    return finish('failed', {
      error:
        code === 'clone_failed'
          ? "The repository could not be cloned with the employee's account."
          : code === 'unavailable'
            ? 'The container sandbox (Docker) is not running on the worker.'
            : code === 'image'
              ? 'The container image could not be downloaded.'
              : 'The check stopped with an unexpected error. Try again.',
    });
  } finally {
    await checkout
      ?.cleanup()
      .catch((err: unknown) => log.warn({ err }, 'could not delete a checkout'));
    await deps.containers
      .dispose(session)
      .catch((err: unknown) => log.warn({ err }, 'could not remove the setup containers'));
  }
}

/** Whether anyone working in the repository (or the one checking it) takes screenshots. */
async function screenshotsWanted(
  deps: Pick<SetupDeps, 'db'>,
  orgId: string,
  repo: string,
  checkerRole: string,
): Promise<boolean> {
  const roles = await withTenant(deps.db, orgId, (trx) =>
    trx
      .selectFrom('workforce.employee_repos as r')
      .innerJoin('workforce.ai_profiles as p', 'p.member_id', 'r.member_id')
      .select('p.role_key')
      .where('r.repo', '=', repo)
      .execute(),
  );
  return [checkerRole, ...roles.map((r) => r.role_key)].some(
    // Screenshots and end-to-end tests (QA) both serve the app.
    (role) => roleKit(role).evidence !== 'report',
  );
}

/** Serve the app and take one screenshot, signing in when a test user is set; findings say how it went. */
async function tryPreview(
  deps: SetupDeps,
  input: {
    setup: RepoSetup;
    session: { id: string; orgId: string; image: string };
    checkout: { dir: string; home: string };
    build: { image: string; install: string | null };
    orgId: string;
    log: Logger;
  },
): Promise<SetupFinding[]> {
  const { setup, checkout } = input;
  const findings: SetupFinding[] = [];
  const loginPath = setup.overrides.previewLogin;
  const hasUser = setup.secrets.some((x) => x.use === 'preview');
  if (loginPath && !hasUser) {
    findings.push({
      level: 'warning',
      code: 'preview_user_missing',
      message: `A sign-in page (${loginPath}) is set for screenshots, but no test user: add its user name and password.`,
    });
  } else if (hasUser && !loginPath) {
    findings.push({
      level: 'warning',
      code: 'preview_login_missing',
      message:
        "A test user is set for screenshots, but no sign-in page: add the path of the app's sign-in page (like /login).",
    });
  }
  const appKeys = await keysForStep(deps, {
    orgId: input.orgId,
    secrets: setup.secrets,
    step: 'checks',
    home: checkout.home,
  });
  const loginKeys =
    loginPath && hasUser
      ? await keysForStep(deps, {
          orgId: input.orgId,
          secrets: setup.secrets,
          step: 'preview',
          home: checkout.home,
        })
      : null;
  let r: EvidenceResult;
  try {
    r = await takeScreenshots(deps, {
      session: input.session,
      dir: checkout.dir,
      home: checkout.home,
      image: input.build.image,
      command: await previewCommand(
        checkout.dir,
        setup.overrides,
        scriptRunner(input.build.install),
      ),
      pages: ['/'],
      key: 'setup',
      keys: appKeys,
      settings: deps.evidence!,
      timeoutMs: Math.min(deps.stepTimeoutMs, 600_000),
      ...(loginKeys?.envFile && loginPath
        ? { login: { path: loginPath, envFile: loginKeys.envFile, scrub: loginKeys.scrub } }
        : {}),
    });
  } finally {
    await appKeys.cleanup();
    await loginKeys?.cleanup();
  }
  input.log.info(
    { ok: r.ok, command: r.command, sign_in: r.signIn ?? null, why: r.ok ? null : r.why },
    'screenshot preview tried',
  );
  if (!r.ok) {
    findings.push({
      level: 'warning',
      code: 'preview_failed',
      message: `Screenshots for tickets (dev evidence) will not work: ${r.why}. Set the Preview command to how the app is served, or fix its dev script.`,
    });
  } else {
    findings.push({
      level: 'info',
      code: 'preview_ok',
      message: `Screenshots work: the app starts with ${r.command}${r.signIn?.ok ? ' and the test user signs in' : ''}.`,
    });
  }
  if (r.signIn && !r.signIn.ok) {
    findings.push({
      level: 'warning',
      code: 'preview_sign_in_failed',
      message: `The test user could not sign in for screenshots: ${r.signIn.why ?? 'unknown reason'}. Check its user name, password and the sign-in page.`,
    });
  }
  return findings;
}
