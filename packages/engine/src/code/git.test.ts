import { execFileSync } from 'node:child_process';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  canPush,
  commitAndPush,
  currentBranch,
  pushHint,
  reviewChanges,
  startBranch,
  workBranchName,
} from './git';
import { LocalSandbox } from './sandbox';

const env = { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' };
const sh = (cwd: string, ...args: string[]) =>
  execFileSync('git', args, { cwd, env }).toString().trim();

describe('git in a work checkout', () => {
  let origin = '';
  let bare = '';
  const sandbox = new LocalSandbox();

  beforeAll(() => {
    origin = mkdtempSync(join(tmpdir(), 'aiw-work-origin-'));
    sh(origin, 'init', '--quiet', '--initial-branch=stage');
    writeFileSync(join(origin, 'app.ts'), 'export const a = 1;\n');
    writeFileSync(join(origin, '.gitignore'), 'node_modules/\n');
    sh(origin, 'add', '.');
    sh(origin, '-c', 'user.name=T', '-c', 'user.email=t@t', 'commit', '--quiet', '-m', 'first');
    bare = `${origin}.git`;
    sh(tmpdir(), 'clone', '--quiet', '--bare', origin, bare);
  });
  afterAll(() => {
    rmSync(origin, { recursive: true, force: true });
    rmSync(bare, { recursive: true, force: true });
  });

  it('names the branch after the ticket and the employee', () => {
    expect(workBranchName('PF-7748', 'Nova')).toBe('feature/PF-7748-nova');
    expect(workBranchName('PF-1', 'Dev Bot 2!')).toBe('feature/PF-1-dev-bot-2');
  });

  it('commits as the employee and pushes its own branch, never running repository hooks', async () => {
    const c = await sandbox.checkout({
      cloneUrl: `file://${bare}`,
      publicUrl: 'https://bitbucket.org/acme/web.git',
      secrets: [],
    });
    try {
      expect(await currentBranch(c.dir, c.home)).toBe('stage');
      await startBranch(c.dir, c.home, 'feature/PF-1-nova');
      // Project code could plant hooks or point git at its own: none of them may run here.
      const marker = join(c.home, 'hook-ran');
      mkdirSync(join(c.dir, '.husky'), { recursive: true });
      for (const hook of [
        join(c.dir, '.git', 'hooks', 'pre-commit'),
        join(c.dir, '.husky', 'pre-commit'),
      ]) {
        writeFileSync(hook, `#!/bin/sh\ntouch ${marker}\n`);
        chmodSync(hook, 0o755);
      }
      sh(c.dir, 'config', 'core.hooksPath', '.husky');
      writeFileSync(join(c.dir, 'app.ts'), 'export const a = 2;\n');
      writeFileSync(join(c.dir, 'widget.ts'), 'export const w = true;\n');

      const review = await reviewChanges(c.dir, c.home);
      expect(review.problems).toEqual([]);
      expect(review.files.map((f) => f.path).sort()).toEqual(['app.ts', 'widget.ts']);
      expect(review.dropped).toEqual([
        { path: '.husky/pre-commit', why: 'git hooks or submodules' },
      ]);
      const commit = await commitAndPush(c.dir, c.home, {
        authorName: 'Nova',
        authorEmail: 'nova@acme.test',
        message: 'PF-1: Snapshot widget',
        branch: 'feature/PF-1-nova',
        pushUrl: `file://${bare}`,
        secrets: [],
      });
      expect(existsSync(marker)).toBe(false);
      expect(sh(bare, 'rev-parse', 'refs/heads/feature/PF-1-nova')).toBe(commit);
      expect(sh(bare, 'log', '-1', '--format=%an <%ae>|%s', commit)).toBe(
        'Nova <nova@acme.test>|PF-1: Snapshot widget',
      );
      expect(sh(bare, 'rev-parse', 'refs/heads/stage')).not.toBe(commit);
    } finally {
      await c.cleanup();
    }
  });

  it('leaves out blocked files and refuses links, secrets and large changes', async () => {
    const c = await sandbox.checkout({
      cloneUrl: `file://${bare}`,
      publicUrl: 'https://bitbucket.org/acme/web.git',
      secrets: [],
    });
    try {
      writeFileSync(join(c.dir, '.env'), 'TOKEN=x\n');
      writeFileSync(join(c.dir, 'bitbucket-pipelines.yml'), 'pipelines: {}\n');
      symlinkSync('/etc/hosts', join(c.dir, 'hosts.ts'));
      writeFileSync(join(c.dir, 'config.ts'), `export const key = 'sk-${'a'.repeat(40)}';\n`);
      const review = await reviewChanges(c.dir, c.home);
      expect(review.dropped.map((d) => d.path).sort()).toEqual(['.env', 'bitbucket-pipelines.yml']);
      expect(review.files.map((f) => f.path).sort()).toEqual(['config.ts', 'hosts.ts']);
      expect(review.problems).toContain('hosts.ts is a symbolic link');
      expect(review.problems).toContain('config.ts seems to contain a secret');

      for (let i = 0; i < 45; i++)
        writeFileSync(join(c.dir, `f${i}.ts`), `export const v${i} = ${i};\n`);
      const big = await reviewChanges(c.dir, c.home);
      expect(big.problems.join(' ')).toMatch(/changes \d+ files \(the limit is 40\)/);
    } finally {
      await c.cleanup();
    }
  });

  it('checks it may push without pushing, and says why a push is refused', async () => {
    const c = await sandbox.checkout({
      cloneUrl: `file://${bare}`,
      publicUrl: 'https://github.com/acme/web.git',
      secrets: [],
    });
    try {
      const before = sh(bare, 'for-each-ref', '--format=%(refname)');
      expect(await canPush(c.dir, c.home, { pushUrl: `file://${bare}`, secrets: [] })).toEqual({
        ok: true,
      });
      // A dry run: the origin has no new branch.
      expect(sh(bare, 'for-each-ref', '--format=%(refname)')).toBe(before);
      const refused = await canPush(c.dir, c.home, {
        pushUrl: `file://${bare}-missing/token-xyz`,
        secrets: ['token-xyz'],
      });
      expect(refused.ok).toBe(false);
      expect(JSON.stringify(refused)).not.toContain('token-xyz');
    } finally {
      await c.cleanup();
    }
    expect(
      pushHint('remote: Permission to acme/web.git denied to nova. ... error: 403', 'github'),
    ).toContain('Contents to "Read and write"');
    expect(pushHint('The requested URL returned error: 403', 'bitbucket')).toContain(
      'write:repository',
    );
    expect(pushHint('remote: error: GH006: Protected branch update failed', 'github')).toContain(
      'branch protection',
    );
    expect(pushHint('fatal: Authentication failed', 'github')).toContain('reconnect');
  });
});
