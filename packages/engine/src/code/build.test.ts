import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { nodeMajor, resolveBuild, SYNTAX_CHECK } from './build';

describe('working out how to build a repository', () => {
  const dirs: string[] = [];
  const repo = (files: Record<string, string>) => {
    const dir = mkdtempSync(join(tmpdir(), 'aiw-build-'));
    dirs.push(dir);
    for (const [name, text] of Object.entries(files)) writeFileSync(join(dir, name), text);
    return dir;
  };
  afterEach(() => {
    for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
  });

  it('reads the Node version, package manager and check scripts', async () => {
    const dir = repo({
      'package.json': JSON.stringify({
        scripts: {
          lint: 'eslint .',
          'type-check': 'tsc --noEmit',
          test: 'jest',
          build: 'next build',
        },
      }),
      'package-lock.json': '{}',
      '.nvmrc': 'v18.17.0\n',
    });
    const b = await resolveBuild(dir, undefined);
    expect(b).toMatchObject({
      image: 'node:18-bookworm-slim',
      install: 'npm ci --no-audit --no-fund',
      source: 'detected',
    });
    expect(b.checks).toEqual([
      { name: 'lint', command: 'npm run lint' },
      { name: 'type-check', command: 'npm run type-check' },
      { name: 'test', command: 'npm run test' },
    ]);
  });

  it('uses pnpm or yarn from the lock file, and a build when nothing else checks', async () => {
    const pnpm = await resolveBuild(
      repo({
        'package.json': JSON.stringify({
          engines: { node: '>=20' },
          scripts: { build: 'vite build' },
        }),
        'pnpm-lock.yaml': '',
      }),
      undefined,
    );
    expect(pnpm.image).toBe('node:20-bookworm-slim');
    expect(pnpm.install).toBe('corepack pnpm install --frozen-lockfile');
    expect(pnpm.checks).toEqual([{ name: 'build', command: 'corepack pnpm run build' }]);

    const yarn = await resolveBuild(
      repo({
        'package.json': JSON.stringify({
          scripts: { test: 'echo "Error: no test specified" && exit 1' },
        }),
        'yarn.lock': '',
      }),
      undefined,
    );
    expect(yarn.install).toBe('corepack yarn install --frozen-lockfile');
    // No check scripts: Node's own tools, nothing new installed.
    expect(yarn.checks.map((c) => c.name)).toEqual(['syntax', 'test']);
    expect(yarn.checks[1]!.command).toBe('node --test');
    expect(yarn.notes).toContain(
      "no lint, typecheck, test or build script found: checking with Node's own tools (syntax, test)",
    );

    // TypeScript in the project: its compiler checks the types.
    const ts = await resolveBuild(
      repo({
        'package.json': JSON.stringify({ devDependencies: { typescript: '^5' } }),
        'tsconfig.json': '{}',
      }),
      undefined,
    );
    expect(ts.checks.map((c) => c.command)).toEqual([
      SYNTAX_CHECK,
      'npx --no-install tsc --noEmit',
      'node --test',
    ]);
  });

  it('prefers the settings, and ignores an image that is not an image name', async () => {
    const dir = repo({ 'package.json': JSON.stringify({ scripts: { test: 'jest' } }) });
    const b = await resolveBuild(dir, {
      image: 'node:22',
      install: 'npm install',
      checks: ['npm run lint -- --max-warnings=0', ' '],
    });
    expect(b).toMatchObject({ image: 'node:22', install: 'npm install', source: 'settings' });
    expect(b.checks).toEqual([{ name: 'lint', command: 'npm run lint -- --max-warnings=0' }]);
    const bad = await resolveBuild(dir, { image: 'node:20; rm -rf /' });
    expect(bad.image).toBe('node:20-bookworm-slim');
    expect(bad.notes[0]).toContain('ignored the image setting');
    expect(bad.source).toBe('mixed');
  });

  it('says so when there is nothing to install or check', async () => {
    const b = await resolveBuild(repo({ 'README.md': '# hi' }), undefined);
    expect(b.install).toBeNull();
    expect(b.checks).toEqual([]);
    expect(b.notes[0]).toContain('nothing was installed or checked');
  });

  it('reads Node versions written in different ways', () => {
    expect(nodeMajor('v20.11.1')).toBe(20);
    expect(nodeMajor('>=18 <21')).toBe(18);
    expect(nodeMajor('^22')).toBe(22);
    expect(nodeMajor('lts/iron')).toBeNull();
    expect(nodeMajor(null)).toBeNull();
  });
});
