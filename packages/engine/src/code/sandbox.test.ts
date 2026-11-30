import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { LocalSandbox, SandboxError } from './sandbox';

describe('local sandbox', () => {
  let origin = '';
  const sandbox = new LocalSandbox();

  beforeAll(() => {
    // A small repository to clone, standing in for Bitbucket.
    origin = mkdtempSync(join(tmpdir(), 'aiw-origin-'));
    const git = (...args: string[]) =>
      execFileSync('git', args, {
        cwd: origin,
        env: { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' },
      });
    git('init', '--quiet', '--initial-branch=main');
    writeFileSync(
      join(origin, 'delete-account.ts'),
      'export const canDelete = (loans: number) => loans === 0;\n',
    );
    git('add', '.');
    git('-c', 'user.name=Test', '-c', 'user.email=t@test', 'commit', '--quiet', '-m', 'first');
    // A ticket branch with its own change.
    git('checkout', '--quiet', '-b', 'feature/PF-1');
    writeFileSync(join(origin, 'pf-1.ts'), 'export const pf1 = true;\n');
    git('add', '.');
    git('-c', 'user.name=Test', '-c', 'user.email=t@test', 'commit', '--quiet', '-m', 'pf-1');
    git('checkout', '--quiet', 'main');
  });
  afterAll(() => rmSync(origin, { recursive: true, force: true }));

  it('clones into a fresh folder, leaves no credential behind, and cleans up', async () => {
    const c = await sandbox.checkout({
      cloneUrl: `file://${origin}`,
      publicUrl: 'https://bitbucket.org/acme/web.git',
      secrets: ['token-123'],
    });
    expect(readFileSync(join(c.dir, 'delete-account.ts'), 'utf8')).toContain('canDelete');
    expect(c.commit).toMatch(/^[0-9a-f]{40}$/);
    expect(existsSync(c.home)).toBe(true);
    // The remote is the public address: the clone address (with any token) is gone.
    expect(readFileSync(join(c.dir, '.git', 'config'), 'utf8')).toContain(
      'url = https://bitbucket.org/acme/web.git',
    );
    expect(readFileSync(join(c.dir, '.git', 'config'), 'utf8')).not.toContain(origin);
    await c.cleanup();
    await c.cleanup();
    expect(existsSync(c.dir)).toBe(false);
  });

  it('reads the first preferred branch that exists, else the main branch', async () => {
    const c = await sandbox.checkout({
      cloneUrl: `file://${origin}`,
      publicUrl: 'https://bitbucket.org/acme/web.git',
      secrets: [],
      branches: ['feature/PF-9', 'feature/PF-1', 'stage'],
    });
    expect(c.branch).toBe('feature/PF-1');
    expect(existsSync(join(c.dir, 'pf-1.ts'))).toBe(true);
    await c.cleanup();
    const main = await sandbox.checkout({
      cloneUrl: `file://${origin}`,
      publicUrl: 'https://bitbucket.org/acme/web.git',
      secrets: [],
      branches: ['nope', '--upload-pack=evil'],
    });
    expect(main.branch).toBeNull();
    expect(existsSync(join(main.dir, 'pf-1.ts'))).toBe(false);
    await main.cleanup();
  });

  it('reports a failed clone without the token', async () => {
    const err = await sandbox
      .checkout({
        cloneUrl: `file://${origin}-missing/secret-token-xyz`,
        publicUrl: 'https://bitbucket.org/acme/none.git',
        secrets: ['secret-token-xyz'],
      })
      .catch((e: unknown) => e);
    expect(err).toBeInstanceOf(SandboxError);
    expect((err as SandboxError).code).toBe('clone_failed');
    expect((err as Error).message).not.toContain('secret-token-xyz');
  });
});
