import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { containerUser, DockerContainers, findDocker } from './container';

/** Real containers: runs only where Docker is running (skipped otherwise). */
const docker = findDocker();
let running = false;
try {
  execFileSync(docker, ['version', '--format', '{{.Server.Version}}'], {
    stdio: 'ignore',
    timeout: 10_000,
    env: { ...process.env, PATH: `${docker.replace(/\/docker$/, '')}:${process.env.PATH}` },
  });
  running = true;
} catch {
  running = false;
}

describe('the user project code runs as', () => {
  it('is the worker’s own user on Linux, never root, and 1000 elsewhere', () => {
    expect(containerUser('linux', { uid: 1001, gid: 127 })).toBe('1001:127');
    expect(containerUser('linux', { uid: 0, gid: 0 })).toBe('1000:1000');
    expect(containerUser('darwin', { uid: 501, gid: 20 })).toBe('1000:1000');
  });
});

describe.skipIf(!running)('docker work containers', () => {
  const containers = new DockerContainers({ cpus: 1, memoryMb: 512 });
  const session = {
    id: `t${Date.now().toString(36)}`,
    orgId: '00000000-0000-7000-8000-00000000test',
    image: 'node:20-bookworm-slim',
  };
  let dir = '';

  beforeAll(async () => {
    dir = mkdtempSync(join(tmpdir(), 'aiw-ct-'));
    mkdirSync(join(dir, '.git'));
    writeFileSync(join(dir, '.git', 'config'), '[core]\n');
    writeFileSync(join(dir, 'index.js'), 'console.log("hello from the project")\n');
    process.env.AIW_TEST_SECRET = 'do-not-leak';
    await containers.prepare(session);
  }, 600_000);
  afterAll(async () => {
    delete process.env.AIW_TEST_SECRET;
    await containers.dispose(session);
    rmSync(dir, { recursive: true, force: true });
  });

  const run = (command: string, network = false) =>
    containers.run(session, { dir, image: session.image, command, network, timeoutMs: 60_000 });

  it('runs project code in the checkout, as an unprivileged user, without secrets', async () => {
    const r = await run('node index.js && id -u && env');
    expect(r.ok).toBe(true);
    expect(r.output).toContain('hello from the project');
    expect(r.output).toMatch(new RegExp(`^${containerUser().split(':')[0]}$`, 'm'));
    expect(r.output).toContain('CI=true');
    expect(r.output).not.toContain('do-not-leak');
    expect(r.output).not.toMatch(/OPENAI|DATABASE_URL|TOKEN_ENCRYPTION/);
  });

  it('keeps .git read-only and dependencies out of the checkout', async () => {
    const r = await run('echo "[core]\\n\\thooksPath = /tmp" >> .git/config');
    expect(r.ok).toBe(false);
    expect(readFileSync(join(dir, '.git', 'config'), 'utf8')).toBe('[core]\n');
    const w = await run('echo dep > node_modules/dep.txt && echo ok > out.txt');
    expect(w.ok).toBe(true);
    expect(readFileSync(join(dir, 'out.txt'), 'utf8')).toBe('ok\n');
    // The session's dependencies stay in its volume, across containers.
    const again = await run('cat node_modules/dep.txt');
    expect(again.output.trim()).toBe('dep');
  });

  it('mounts keys read-only from outside the checkout, and environment values from a file', async () => {
    const home = mkdtempSync(join(tmpdir(), 'aiw-ct-home-'));
    const npmrc = join(home, 'npmrc');
    writeFileSync(npmrc, '@acme:registry=https://npm.example.test/\n', { mode: 0o600 });
    const envFile = join(home, 'env');
    writeFileSync(envFile, 'TEST_SETTING=from-env-file\n', { mode: 0o600 });
    try {
      const r = await containers.run(session, {
        dir,
        image: session.image,
        command: 'npm config get @acme:registry && echo "$TEST_SETTING" && ! echo x >> .npmrc',
        network: false,
        timeoutMs: 60_000,
        mounts: [{ source: npmrc, target: '.npmrc' }],
        envFile,
      });
      expect(r.output).toContain('https://npm.example.test/');
      expect(r.output).toContain('from-env-file');
      // The mount point docker made in the checkout is gone afterwards.
      expect(existsSync(join(dir, '.npmrc'))).toBe(false);
      expect(r.ok).toBe(true);
      const without = await run('npm config get @acme:registry');
      expect(without.output).not.toContain('npm.example.test');
      // A repository .npmrc naming another registry is covered for the install, untouched outside.
      writeFileSync(join(dir, '.npmrc'), '@acme:registry=https://internal.example.test/\n');
      const covered = await containers.run(session, {
        dir,
        image: session.image,
        command: 'npm config get @acme:registry',
        network: false,
        timeoutMs: 60_000,
        mounts: [{ source: npmrc, target: '.npmrc' }],
      });
      expect(covered.output).toContain('https://npm.example.test/');
      expect(readFileSync(join(dir, '.npmrc'), 'utf8')).toContain('internal.example.test');
      rmSync(join(dir, '.npmrc'));
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  it('has no network for checks, and stops a command at its time limit', async () => {
    const offline = await run(
      "node -e \"require('https').get('https://registry.npmjs.org', () => process.exit(0)).on('error', () => process.exit(3))\"",
    );
    expect(offline.exitCode).toBe(3);
    const slow = await containers.run(session, {
      dir,
      image: session.image,
      command: 'sleep 30',
      network: false,
      timeoutMs: 2_000,
    });
    expect(slow).toMatchObject({ ok: false, timedOut: true });
  });
});
