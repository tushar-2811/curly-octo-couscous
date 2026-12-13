import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { RepoBuild, ServiceKind } from '@aiw/db';
import { resolveServices, SERVICES } from './services';

/**
 * How ticket work installs and checks a repository. An admin may set it per repository on the
 * code host tool; anything not set is worked out from the checkout itself (the Node version,
 * the package manager from the lock file, and the lint, typecheck and test scripts). Missing a
 * package.json, nothing is run and the work says so.
 */

export interface ResolvedBuild {
  image: string;
  install: string | null;
  checks: { name: string; command: string }[];
  /** Where each part came from, for the logs and the pull request. */
  source: 'settings' | 'detected' | 'mixed';
  notes: string[];
  /** Databases started next to the checks (services.ts), and where each was found. */
  services: { kind: ServiceKind; label: string; from: string | null }[];
  /** More variable names from .env.example that point at a service. */
  serviceVars: Record<string, ServiceKind>;
}

const DEFAULT_NODE = 20;

/** Every JavaScript file parses (not dependencies or build output). */
export const SYNTAX_CHECK =
  'find . \\( -path ./node_modules -o -path ./.git -o -path ./dist -o -path ./build -o -path ./coverage \\) -prune -o \\( -name "*.js" -o -name "*.cjs" -o -name "*.mjs" \\) -type f -print0 | xargs -0 -r -n 50 node --check';
const IMAGE = /^[a-z0-9][a-z0-9._/-]{0,120}(:[\w.-]{1,60})?(@sha256:[a-f0-9]{64})?$/;

async function read(dir: string, file: string): Promise<string | null> {
  try {
    return await readFile(join(dir, file), 'utf8');
  } catch {
    return null;
  }
}

/** "v18.17.0", ">=18", "^20.1", "lts/hydrogen"… → the major version, when there is one. */
export function nodeMajor(spec: string | null | undefined): number | null {
  const m = /(\d{2})(?:\.|$|\s|\D)/.exec((spec ?? '').trim());
  const n = m ? Number(m[1]) : NaN;
  return n >= 14 && n <= 30 ? n : null;
}

const name = (command: string) =>
  command
    .replace(/^(corepack\s+)?(npm|pnpm|yarn)\s+(run\s+)?/, '')
    .split(/\s+/)[0]!
    .slice(0, 40);

export async function resolveBuild(
  dir: string,
  settings: RepoBuild | undefined,
): Promise<ResolvedBuild> {
  const notes: string[] = [];
  const pkgText = await read(dir, 'package.json');
  let pkg: {
    scripts?: Record<string, string>;
    dependencies?: Record<string, string>;
    devDependencies?: Record<string, string>;
    engines?: { node?: string };
    packageManager?: string;
  } = {};
  if (pkgText) {
    try {
      pkg = JSON.parse(pkgText) as typeof pkg;
    } catch {
      notes.push('package.json could not be read');
    }
  }

  // Image: the setting, else node:<major> from .nvmrc, .node-version or engines.
  let image = settings?.image?.trim() || '';
  if (image && !IMAGE.test(image)) {
    notes.push(`ignored the image setting "${image.slice(0, 60)}" (not an image name)`);
    image = '';
  }
  if (!image) {
    const major =
      nodeMajor(await read(dir, '.nvmrc')) ??
      nodeMajor(await read(dir, '.node-version')) ??
      nodeMajor(pkg.engines?.node) ??
      DEFAULT_NODE;
    image = `node:${major}-bookworm-slim`;
  }

  // Package manager: the packageManager field, else the lock file.
  const pm = pkg.packageManager?.startsWith('pnpm')
    ? 'pnpm'
    : pkg.packageManager?.startsWith('yarn')
      ? 'yarn'
      : (await read(dir, 'pnpm-lock.yaml')) !== null
        ? 'pnpm'
        : (await read(dir, 'yarn.lock')) !== null
          ? 'yarn'
          : 'npm';
  const hasNpmLock = (await read(dir, 'package-lock.json')) !== null;
  const run = (script: string) =>
    pm === 'npm' ? `npm run ${script}` : `corepack ${pm} run ${script}`;

  let install = settings?.install?.trim() || null;
  if (!install && pkgText) {
    install =
      pm === 'pnpm'
        ? 'corepack pnpm install --frozen-lockfile'
        : pm === 'yarn'
          ? 'corepack yarn install --frozen-lockfile'
          : hasNpmLock
            ? 'npm ci --no-audit --no-fund'
            : 'npm install --no-audit --no-fund';
  }

  let checks = (settings?.checks ?? [])
    .map((c) => c.trim())
    .filter(Boolean)
    .slice(0, 6)
    .map((command) => ({ name: name(command), command }));
  if (checks.length === 0 && pkgText) {
    const scripts = pkg.scripts ?? {};
    const has = (s: string) =>
      typeof scripts[s] === 'string' && !/no test specified/.test(scripts[s]!);
    const found = [
      'lint',
      ['typecheck', 'type-check', 'tsc', 'check-types', 'types'].find(has),
      'test',
    ].filter((s): s is string => Boolean(s) && has(s!));
    // Nothing to check: a build at least shows the code compiles.
    if (found.length === 0 && has('build')) found.push('build');
    checks = found.map((s) => ({ name: s, command: run(s) }));
  }
  if (!pkgText && !settings?.install && checks.length === 0) {
    notes.push('no package.json and no build settings: nothing was installed or checked');
  }
  if (pkgText && checks.length === 0 && !settings?.checks?.length) {
    // No check scripts (a small Express app, say): Node's own tools, so nothing new is
    // installed. A syntax check of every JavaScript file, the TypeScript compiler when the
    // project has it, and Node's test runner (it passes while there are no tests yet).
    const typescript = Boolean(pkg.dependencies?.typescript ?? pkg.devDependencies?.typescript);
    checks = [
      { name: 'syntax', command: SYNTAX_CHECK },
      ...(typescript && (await read(dir, 'tsconfig.json')) !== null
        ? [{ name: 'typecheck', command: 'npx --no-install tsc --noEmit' }]
        : []),
      { name: 'test', command: 'node --test' },
    ];
    notes.push(
      `no lint, typecheck, test or build script found: checking with Node's own tools (${checks
        .map((c) => c.name)
        .join(', ')})`,
    );
  }

  const fromSettings = Boolean(settings?.image || settings?.install || settings?.checks?.length);
  const allSettings = Boolean(settings?.image && settings?.install && settings?.checks?.length);
  const services = await resolveServices(dir, settings);
  return {
    image,
    install,
    checks,
    source: allSettings ? 'settings' : fromSettings ? 'mixed' : 'detected',
    notes,
    services: services.kinds.map((kind) => ({
      kind,
      label: SERVICES[kind].label,
      from: services.from[kind] ?? null,
    })),
    serviceVars: services.extraVars,
  };
}
