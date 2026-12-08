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

export type EvidenceResult =
  | { ok: true; shots: Screenshot[]; skipped: { page: string; why: string }[]; command: string }
  | { ok: false; why: string; command: string | null };

const MAX_PAGES = 4;
const PORTS = [3000, 5173, 4200, 4321, 8080, 4173, 3001, 8000, 5000];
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
 * The browser side, run in Playwright's image: wait for the app on one of the usual ports,
 * then open each page and take a screenshot. Writes results.json next to the pictures.
 */
const SHOOT = String.raw`
import { createRequire } from 'node:module';
import { writeFileSync } from 'node:fs';
import http from 'node:http';
const require = createRequire(import.meta.url);
const { chromium } = require(process.env.AIW_PLAYWRIGHT);
const pages = JSON.parse(process.env.AIW_PAGES);
const ports = JSON.parse(process.env.AIW_PORTS);
const out = '/aiw/out';
const until = Date.now() + Number(process.env.AIW_WAIT_MS);
const answers = (port) => new Promise((resolve) => {
  const req = http.get({ host: 'localhost', port, path: '/', timeout: 3000 }, (res) => { res.resume(); resolve(true); });
  req.on('error', () => resolve(false));
  req.on('timeout', () => { req.destroy(); resolve(false); });
});
let port = null;
while (port === null && Date.now() < until) {
  for (const p of ports) { if (await answers(p)) { port = p; break; } }
  if (port === null) await new Promise((r) => setTimeout(r, 2000));
}
if (port === null) {
  writeFileSync(out + '/results.json', JSON.stringify({ error: 'no_server' }));
  process.exit(0);
}
const browser = await chromium.launch({ args: ['--no-sandbox'] });
const results = [];
try {
  const context = await browser.newContext({ viewport: { width: 1440, height: 900 } });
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
writeFileSync(out + '/results.json', JSON.stringify({ port, results }));
`;

/** What the browser side leaves in results.json. */
interface ShootResults {
  error?: string;
  port?: number;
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
    input.keys.scrub.reduce((t, v) => (v ? t.split(v).join('[hidden]') : t), text);
  let app: Awaited<ReturnType<WorkContainers['start']>> | null = null;
  try {
    await mkdir(outDir, { recursive: true });
    // The browser runs as another user than this service: it must be able to write here.
    await chmod(outDir, 0o777);
    await writeFile(join(work, 'shoot.mjs'), SHOOT, { mode: 0o644 });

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
      env: [
        `AIW_PLAYWRIGHT=${lib}/node_modules/playwright-core`,
        `AIW_PAGES=${JSON.stringify(input.pages)}`,
        `AIW_PORTS=${JSON.stringify(PORTS)}`,
        `AIW_WAIT_MS=${Math.min(180_000, Math.max(30_000, left() - 120_000))}`,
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
    if (shots.length === 0) {
      return {
        ok: false,
        why: `no page could be captured (${skipped.map((s) => `${s.page}: ${s.why}`).join('; ')})`,
        command,
      };
    }
    return { ok: true, shots, skipped, command };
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
}): string {
  const code = (s: string) => `{{${s.replace(/[{}]/g, '')}}}`;
  const head = 'h3. dev evidence';
  const what = input.revision ? 'after the review changes' : 'with the change';
  const where = `[pull request|${input.prUrl}]${input.commit ? `, commit ${code(input.commit.slice(0, 7))}` : ''}`;
  const r = input.result;
  if (!r.ok) {
    return [
      head,
      `I could not take screenshots ${what} (${where}): ${r.why.replace(/[{}[\]|!]/g, '')}.`,
      'Please check the change in the pull request itself.',
    ].join('\n\n');
  }
  const lines = [
    head,
    `Screens ${what}, from ${where}, served with ${code(r.command)} (no backend network: data that comes from other services may be missing).`,
  ];
  for (const s of r.shots) {
    const note = redirected(s)
      ? ` _(opened ${code(s.finalPath)} instead: it may need a signed-in user)_`
      : s.status && s.status >= 400
        ? ` _(answered ${s.status})_`
        : '';
    lines.push(`*${code(s.page)}*${note}\n!${s.name}|width=900!`);
  }
  if (r.skipped.length > 0) {
    lines.push(
      `Not captured: ${r.skipped.map((s) => `${code(s.page)} (${s.why.replace(/[{}[\]|!\n]/g, ' ').slice(0, 120)})`).join(', ')}.`,
    );
  }
  lines.push(`_${input.employee} (AI employee)_`);
  return lines.join('\n\n');
}
