import { chmod, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { RepoBuild } from '@aiw/db';
import type { Logger } from '@aiw/logger';
import type { WorkContainers, WorkSession } from './container';

/**
 * Dev evidence: after a frontend change, screenshots of the pages it changed, for the ticket.
 * The app is served in a work container with no network (the project's own command, with the
 * keys the checks get); a browser container (Playwright's image) joins that container's
 * network only, so it reaches the app on localhost (IPv4 or IPv6) and nothing else. The browser never gets
 * a key. Failing here never fails the work: the reason goes on the ticket instead.
 */

export interface EvidenceSettings {
  /** The browser image, e.g. "mcr.microsoft.com/playwright:v1.49.1-noble". */
  image: string;
  /** The playwright-core version matching the image's browsers, e.g. "1.49.1". */
  playwright: string;
}

export interface Screenshot {
  /** The page asked for, e.g. "/settings". */
  page: string;
  /** Where the browser ended up (a redirect to a login page shows here). */
  finalPath: string;
  status: number | null;
  /** A file name for the ticket, e.g. "PF-1-1-settings.png". */
  name: string;
  data: Buffer;
}

/** Signing in as the repository's test user before the pages, when one is set. */
export interface SignIn {
  ok: boolean;
  why?: string;
}

export type EvidenceResult =
  | {
      ok: true;
      shots: Screenshot[];
      skipped: { page: string; why: string }[];
      command: string;
      signIn?: SignIn;
    }
  | { ok: false; why: string; command: string | null; signIn?: SignIn };

/** The test user's settings (repository keys used only to sign in for screenshots). */
export const PREVIEW_USER_KEYS = ['PREVIEW_USERNAME', 'PREVIEW_PASSWORD'] as const;

const MAX_PAGES = 4;
export const PORTS = [3000, 5173, 4200, 4321, 8080, 4173, 3001, 8000, 5000];
const PAGE = /^\/[A-Za-z0-9\-._~%!$&'()*+,;=:@/?#]*$/;
const MAX_IMAGE_BYTES = 8 * 1024 * 1024;

/** The paths the agent named, kept to safe app paths (never another site). */
export function evidencePages(pages: string[] | undefined): string[] {
  const out: string[] = [];
  for (const raw of pages ?? []) {
    const p = raw.trim();
    if (p.length > 200 || !PAGE.test(p) || p.startsWith('//')) continue;
    if (!out.includes(p)) out.push(p);
    if (out.length >= MAX_PAGES) break;
  }
  return out;
}

/** The playwright-core version in a Playwright image tag ("…:v1.49.1-noble" → "1.49.1"). */
export function playwrightVersionOf(image: string): string | null {
  return /:v(\d+\.\d+\.\d+)/.exec(image)?.[1] ?? null;
}

/** How the app is served: the setting, else the dev script, else the start script. */
export async function previewCommand(
  dir: string,
  settings: RepoBuild | undefined,
  run: (script: string) => string,
): Promise<string | null> {
  const set = settings?.preview?.trim();
  if (set) return set;
  try {
    const pkg = JSON.parse(await readFile(join(dir, 'package.json'), 'utf8')) as {
      scripts?: Record<string, string>;
    };
    if (pkg.scripts?.dev) return run('dev');
    if (pkg.scripts?.start) return run('start');
  } catch {
    // No package.json, or not readable: nothing to serve.
  }
  return null;
}

/** How a package script runs, from the install command the build uses. */
export function scriptRunner(install: string | null): (script: string) => string {
  const pm = /\bpnpm\b/.test(install ?? '')
    ? 'pnpm'
    : /\byarn\b/.test(install ?? '')
      ? 'yarn'
      : 'npm';
  return (script) => (pm === 'npm' ? `npm run ${script}` : `corepack ${pm} run ${script}`);
}

/** "/settings/appearance?tab=1" → "settings-appearance" (for file names). */
const slug = (page: string) =>
  page
    .replace(/[?#].*$/, '')
    .replace(/[^A-Za-z0-9]+/g, '-')
    .replace(/^-|-$/g, '')
    .slice(0, 40) || 'home';

/**
 * Browser-side: sign in as the test user (PREVIEW_USERNAME and PREVIEW_PASSWORD from the
 * environment) on the sign-in page, in a Playwright browser context. Shared by the
 * screenshots and QA's end-to-end tests.
 */
export const SIGN_IN_JS = String.raw`
async function signIn(context, url) {
  const user = process.env.PREVIEW_USERNAME;
  const pass = process.env.PREVIEW_PASSWORD;
  const tab = await context.newPage();
  try {
    try {
      await tab.goto(url, { waitUntil: 'networkidle', timeout: 60000 });
    } catch (err) {
      if (!String(err).includes('Timeout')) throw err;
    }
    const userField = tab.locator('input[type=email], input[autocomplete=username], input[autocomplete=email], input[name*=user i], input[name*=email i], input[name*=login i], input[id*=user i], input[id*=email i], input[type=text]').first();
    const passField = tab.locator('input[type=password]').first();
    await userField.fill(user, { timeout: 15000 });
    // Two-step sign-in: the password field comes after the user name.
    if (!(await passField.isVisible().catch(() => false))) {
      await userField.press('Enter');
      await passField.waitFor({ state: 'visible', timeout: 15000 });
    }
    await passField.fill(pass, { timeout: 15000 });
    const submit = tab.locator('button[type=submit], input[type=submit]').first();
    if ((await submit.count()) > 0 && (await submit.isVisible().catch(() => false))) {
      await submit.click({ timeout: 10000 });
    } else {
      await passField.press('Enter');
    }
    await tab.waitForLoadState('networkidle', { timeout: 30000 }).catch(() => {});
    await tab.waitForTimeout(1500);
    const still = await tab.locator('input[type=password]').first().isVisible().catch(() => false);
    return still
      ? { ok: false, why: 'the sign-in page still showed after signing in (a wrong user name or password, or a sign-in step this cannot do, like a code)' }
      : { ok: true };
  } catch (err) {
    return { ok: false, why: 'the sign-in form could not be filled in: ' + String(err && err.message || err).split(String.fromCharCode(10))[0].slice(0, 200) };
  } finally {
    await tab.close();
  }
}
`;

/**
 * Browser-side: wait for the app on one of the usual ports (AIW_PORTS, for AIW_WAIT_MS);
 * null when nothing answered.
 */
export const FIND_PORT_JS = String.raw`
async function findPort() {
  const ports = JSON.parse(process.env.AIW_PORTS);
  const until = Date.now() + Number(process.env.AIW_WAIT_MS);
  const answers = (port) => new Promise((resolve) => {
    const req = http.get({ host: 'localhost', port, path: '/', timeout: 3000 }, (res) => { res.resume(); resolve(true); });
    req.on('error', () => resolve(false));
    req.on('timeout', () => { req.destroy(); resolve(false); });
  });
  while (Date.now() < until) {
    for (const p of ports) { if (await answers(p)) return p; }
    await new Promise((r) => setTimeout(r, 2000));
  }
  return null;
}
`;

/**
 * The browser side, run in Playwright's image: wait for the app on one of the usual ports,
 * then open each page and take a screenshot. Writes results.json next to the pictures.
 */
export const SHOOT_SCRIPT = String.raw`
import { createRequire } from 'node:module';
import { writeFileSync } from 'node:fs';
import http from 'node:http';
const require = createRequire(import.meta.url);
const { chromium } = require(process.env.AIW_PLAYWRIGHT);
const pages = JSON.parse(process.env.AIW_PAGES);
const out = '/aiw/out';
${FIND_PORT_JS}
${SIGN_IN_JS}
const port = await findPort();
if (port === null) {
  writeFileSync(out + '/results.json', JSON.stringify({ error: 'no_server' }));
  process.exit(0);
}
const browser = await chromium.launch({ args: ['--no-sandbox'] });
const results = [];
let login = null;
try {
  const context = await browser.newContext({ viewport: { width: 1440, height: 900 } });
  // The test user signs in first (its session cookie is shared by every page after).
  const loginPath = process.env.AIW_LOGIN_PATH;
  if (loginPath && process.env.PREVIEW_USERNAME && process.env.PREVIEW_PASSWORD) {
    login = await signIn(context, 'http://localhost:' + port + loginPath);
  }
  for (const [i, page] of pages.entries()) {
    const tab = await context.newPage();
    const file = 'shot-' + (i + 1) + '.png';
    try {
      let response = null;
      try {
        response = await tab.goto('http://localhost:' + port + page, { waitUntil: 'networkidle', timeout: 60000 });
      } catch (err) {
        if (!String(err).includes('Timeout')) throw err;
      }
      await tab.waitForTimeout(1000);
      await tab.screenshot({ path: out + '/' + file, fullPage: true, timeout: 30000 });
      const at = new URL(tab.url());
      results.push({ page, file, finalPath: at.pathname + at.search, status: response ? response.status() : null });
    } catch (err) {
      results.push({ page, error: String(err && err.message || err).slice(0, 300) });
    } finally {
      await tab.close();
    }
  }
} finally {
  await browser.close();
}
writeFileSync(out + '/results.json', JSON.stringify({ port, results, login }));
`;

/** What the browser side leaves in results.json. */
interface ShootResults {
  error?: string;
  port?: number;
  login?: SignIn | null;
  results?: {
    page: string;
    file?: string;
    finalPath?: string;
    status?: number | null;
    error?: string;
  }[];
}

/** Serve the app, take the screenshots, stop the app. Never throws. */
export async function takeScreenshots(
  deps: { containers: WorkContainers; logger: Logger },
  input: {
    session: WorkSession;
    dir: string;
    home: string;
    /** The project's image (the app runs where its dependencies were installed). */
    image: string;
    command: string | null;
    pages: string[];
    key: string;
    /** The keys the checks get: the app may need them too. */
    keys: { mounts: { source: string; target: string }[]; envFile?: string; scrub: string[] };
    settings: EvidenceSettings;
    timeoutMs: number;
    /**
     * Sign in as the test user first: the sign-in page, and the env file holding
     * PREVIEW_USERNAME and PREVIEW_PASSWORD (given to the browser only, never to the app).
     */
    login?: { path: string; envFile: string; scrub: string[] };
  },
): Promise<EvidenceResult> {
  const log = deps.logger.child({ component: 'dev-evidence' });
  const command = input.command;
  if (!command) {
    return {
      ok: false,
      why: 'the repository has no dev or start script, and no preview command is set for it',
      command: null,
    };
  }
  const started = Date.now();
  const left = () => Math.max(30_000, started + input.timeoutMs - Date.now());
  const work = join(input.home, `evidence-${Date.now().toString(36)}`);
  const outDir = join(work, 'out');
  const scrub = (text: string) =>
    [...input.keys.scrub, ...(input.login?.scrub ?? [])].reduce(
      (t, v) => (v ? t.split(v).join('[hidden]') : t),
      text,
    );
  let app: Awaited<ReturnType<WorkContainers['start']>> | null = null;
  try {
    await mkdir(outDir, { recursive: true });
    // The browser runs as another user than this service: it must be able to write here.
    await chmod(outDir, 0o777);
    await writeFile(join(work, 'shoot.mjs'), SHOOT_SCRIPT, { mode: 0o644 });

    // 1. The browser library, once per organization (cached), matching the image's browsers.
    const lib = `/cache/aiw/playwright-${input.settings.playwright}`;
    const install = await deps.containers.run(input.session, {
      dir: input.dir,
      image: input.settings.image,
      command: `test -d ${lib}/node_modules/playwright-core || npm install --prefix ${lib} --no-audit --no-fund --loglevel=error playwright-core@${input.settings.playwright}`,
      network: true,
      timeoutMs: Math.min(300_000, left()),
    });
    if (!install.ok) {
      log.warn({ output: install.output.slice(-1000) }, 'could not get the browser library');
      return { ok: false, why: 'the browser for screenshots could not be set up', command };
    }

    // 2. The app, with no network, as the checks run.
    app = await deps.containers.start(input.session, {
      dir: input.dir,
      image: input.image,
      command,
      network: false,
      timeoutMs: input.timeoutMs,
      mounts: input.keys.mounts,
      ...(input.keys.envFile ? { envFile: input.keys.envFile } : {}),
      env: ['PORT=3000', 'BROWSER=none'],
    });
    log.info({ command, container: app.name }, 'app started for screenshots');

    // 3. The browser, on the app's network only.
    const shoot = await deps.containers.run(input.session, {
      dir: input.dir,
      image: input.settings.image,
      command: 'node /aiw/shoot.mjs',
      network: false,
      joinNetworkOf: app.name,
      timeoutMs: left(),
      mounts: [{ source: join(work, 'shoot.mjs'), target: '/aiw/shoot.mjs' }],
      outputs: [{ source: outDir, target: '/aiw/out' }],
      ...(input.login ? { envFile: input.login.envFile } : {}),
      env: [
        `AIW_PLAYWRIGHT=${lib}/node_modules/playwright-core`,
        `AIW_PAGES=${JSON.stringify(input.pages)}`,
        `AIW_PORTS=${JSON.stringify(PORTS)}`,
        `AIW_WAIT_MS=${Math.min(180_000, Math.max(30_000, left() - 120_000))}`,
        ...(input.login ? [`AIW_LOGIN_PATH=${input.login.path}`] : []),
      ],
    });
    let results: ShootResults | null = null;
    try {
      results = JSON.parse(await readFile(join(outDir, 'results.json'), 'utf8')) as ShootResults;
    } catch {
      results = null;
    }
    if (!results) {
      log.warn(
        { ok: shoot.ok, timed_out: shoot.timedOut, output: scrub(shoot.output).slice(-1500) },
        'the screenshots did not finish',
      );
      return {
        ok: false,
        why: shoot.timedOut ? 'taking the screenshots took too long' : 'the browser failed',
        command,
      };
    }
    if (results.error === 'no_server') {
      const appLog = scrub(await app.logs()).slice(-1500);
      log.warn({ command, app_log: appLog }, 'the app did not start for screenshots');
      return {
        ok: false,
        why: `the app did not start with \`${command}\` (nothing answered on ${PORTS.slice(0, 4).join(', ')}…)`,
        command,
      };
    }
    const shots: Screenshot[] = [];
    const skipped: { page: string; why: string }[] = [];
    for (const [i, r] of (results.results ?? []).entries()) {
      if (r.error || !r.file) {
        skipped.push({ page: r.page, why: r.error ?? 'no picture' });
        continue;
      }
      const data = await readFile(join(outDir, r.file)).catch(() => null);
      if (!data || data.length === 0 || data.length > MAX_IMAGE_BYTES) {
        skipped.push({ page: r.page, why: data ? 'the picture is too large' : 'no picture' });
        continue;
      }
      shots.push({
        page: r.page,
        finalPath: r.finalPath ?? r.page,
        status: r.status ?? null,
        name: `${input.key}-${i + 1}-${slug(r.page)}.png`,
        data,
      });
    }
    log.info(
      {
        port: results.port,
        shots: shots.map((s) => ({ page: s.page, at: s.finalPath, status: s.status })),
        skipped,
        ms: Date.now() - started,
      },
      'screenshots taken',
    );
    const signIn = results.login
      ? { ok: results.login.ok, ...(results.login.why ? { why: scrub(results.login.why) } : {}) }
      : undefined;
    if (signIn && !signIn.ok) log.warn({ why: signIn.why }, 'the test user could not sign in');
    if (shots.length === 0) {
      return {
        ok: false,
        why: `no page could be captured (${skipped.map((s) => `${s.page}: ${s.why}`).join('; ')})`,
        command,
        ...(signIn ? { signIn } : {}),
      };
    }
    return { ok: true, shots, skipped, command, ...(signIn ? { signIn } : {}) };
  } catch (err) {
    log.error({ err }, 'screenshots failed');
    return { ok: false, why: 'the screenshots could not be taken', command };
  } finally {
    await app?.stop().catch(() => undefined);
    await rm(work, { recursive: true, force: true }).catch(() => undefined);
  }
}

/** Where a page ended up somewhere else (most often a sign-in page). */
export function redirected(shot: Screenshot): boolean {
  const asked = shot.page.replace(/[?#].*$/, '').replace(/\/$/, '') || '/';
  const at = shot.finalPath.replace(/[?#].*$/, '').replace(/\/$/, '') || '/';
  return asked !== at;
}

/** The "dev evidence" comment, in Jira's wiki markup (pictures shown inline). */
export function evidenceComment(input: {
  employee: string;
  prUrl: string;
  commit: string | null;
  result: EvidenceResult;
  /** After review changes, rather than the first pull request. */
  revision: boolean;
  /** The pictures are in the employee's Drive folder (linked below), not attached here. */
  inDrive?: boolean;
}): string {
  const code = (s: string) => `{{${s.replace(/[{}]/g, '')}}}`;
  const head = 'h3. dev evidence';
  const what = input.revision ? 'after the review changes' : 'with the change';
  const where = `[pull request|${input.prUrl}]${input.commit ? `, commit ${code(input.commit.slice(0, 7))}` : ''}`;
  const r = input.result;
  if (!r.ok) {
    return [
      head,
      `I couldn't take screenshots ${what} (${where}): ${r.why.replace(/[{}[\]|!]/g, '')}.`,
      "You'll need to check the change in the pull request itself this time.",
    ].join('\n\n');
  }
  const lines = [
    head,
    `Here's how it looks ${what} (${where}). I ran it with ${code(r.command)} without access to other services, so data that comes from them may be missing.${
      r.signIn?.ok ? ' I signed in as the test user first.' : ''
    }`,
  ];
  if (r.signIn && !r.signIn.ok) {
    lines.push(
      `_Signing in as the test user didn't work (${(r.signIn.why ?? 'unknown').replace(/[{}[\]|!\n]/g, ' ')}), so pages that need a signed-in user show the sign-in page._`,
    );
  }
  for (const s of r.shots) {
    const note = redirected(s)
      ? ` _(opened ${code(s.finalPath)} instead${r.signIn?.ok ? '' : ': it may need a signed-in user'})_`
      : s.status && s.status >= 400
        ? ` _(answered ${s.status})_`
        : '';
    lines.push(
      input.inDrive
        ? `*${code(s.page)}*${note}: ${code(s.name)} in the Drive folder`
        : `*${code(s.page)}*${note}\n!${s.name}|width=900!`,
    );
  }
  if (r.skipped.length > 0) {
    lines.push(
      `I couldn't capture: ${r.skipped.map((s) => `${code(s.page)} (${s.why.replace(/[{}[\]|!\n]/g, ' ').slice(0, 120)})`).join(', ')}.`,
    );
  }
  lines.push(`_${input.employee} (AI employee)_`);
  return lines.join('\n\n');
}

/** A test file, by its name or folder. */
export function isTestPath(path: string): boolean {
  return /(^|\/)(__tests__|tests?|spec)\/|\.(test|spec)\.[cm]?[jt]sx?$/i.test(path);
}

/**
 * The "dev evidence" comment for backend work, in Jira's wiki markup: the checks that passed
 * (with the test databases), the tests the change added or changed, its migrations, and the
 * API changes with examples from the tests. No pictures: the tests are the proof.
 */
export function reportComment(input: {
  employee: string;
  prUrl: string;
  commit: string | null;
  revision: boolean;
  /** Names of the checks that passed after the change. */
  passed: string[];
  /** Test databases the checks had ("Postgres 16"). */
  services: string[];
  /** Files the change touched, with lines added and removed. */
  files: { path: string; added: number; removed: number }[];
  /** Migration files it added or changed. */
  migrations: string[];
  api: {
    endpoint: string;
    change: string;
    example_request: string;
    example_response: string;
  }[];
}): string {
  const code = (s: string) => `{{${s.replace(/[{}]/g, '').replace(/\n/g, ' ')}}}`;
  const plain = (s: string) =>
    s
      .replace(/[{}[\]|!]/g, '')
      .replace(/\s+/g, ' ')
      .trim();
  const block = (title: string, s: string) =>
    `{code:title=${title}}\n${s.replace(/\{code/gi, '{ code').slice(0, 1500)}\n{code}`;
  const what = input.revision ? 'the review changes' : 'this change';
  const where = `[pull request|${input.prUrl}]${input.commit ? `, commit ${code(input.commit.slice(0, 7))}` : ''}`;
  const lines = ['h3. dev evidence', `Here's what backs up ${what} (${where}).`];

  const db =
    input.services.length > 0
      ? `, with a throwaway ${input.services.join(' and ')} for the tests`
      : '';
  lines.push(
    input.passed.length > 0
      ? `*Checks:* ${input.passed.map(code).join(', ')} passed${db}.`
      : "*Checks:* this repository has no checks set up, so there's nothing automatic to show.",
  );

  const tests = input.files.filter((f) => isTestPath(f.path));
  lines.push(
    tests.length > 0
      ? `*Tests added or changed*\n${tests
          .slice(0, 15)
          .map((f) => `* ${code(f.path)} (+${f.added} -${f.removed})`)
          .join('\n')}`
      : '*Tests:* _no test files changed in this pull request._',
  );

  if (input.migrations.length > 0) {
    lines.push(
      `*Migrations* (additive only: the migration guard checked them)\n${input.migrations
        .slice(0, 10)
        .map((m) => `* ${code(m)}`)
        .join('\n')}`,
    );
  }

  if (input.api.length > 0) {
    const items = input.api.slice(0, 8).map((a) => {
      const head = `* ${code(a.endpoint)}${a.change ? `: ${plain(a.change)}` : ''}`;
      const examples = [
        a.example_request.trim() ? block('Request (from the tests)', a.example_request.trim()) : '',
        a.example_response.trim()
          ? block('Response (from the tests)', a.example_response.trim())
          : '',
      ].filter(Boolean);
      return [head, ...examples].join('\n');
    });
    lines.push(`*API changes*\n${items.join('\n')}`);
  }

  lines.push(`_${input.employee} (AI employee)_`);
  return lines.join('\n\n');
}
