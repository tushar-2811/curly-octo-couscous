import { execFile } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';

const run = promisify(execFile);

/**
 * Sandboxes: where a coding agent works. Every session gets a fresh checkout of one allowed
 * repository, made by our code with the employee's own credential; the credential is
 * removed from the checkout before the agent starts, and the whole folder is deleted after.
 *
 * LocalSandbox (now): a temporary folder on this machine. Enough for read-only questions,
 * where the agent's own sandbox stops it changing files, running commands or using the
 * network. Ticket work, which runs project code and tests, needs a container sandbox
 * behind the same interface (later).
 */

export interface Checkout {
  /** The repository's folder: the agent's working directory. */
  dir: string;
  /** A private folder next to it, outside the repository (agent state, scratch). */
  home: string;
  /** The commit that was checked out. */
  commit: string | null;
  /** The branch that was checked out (null: the repository's main branch). */
  branch: string | null;
  /** Delete everything. Safe to call twice. */
  cleanup(): Promise<void>;
}

export interface CheckoutRequest {
  /** Clone address with the credential in it. Never logged or kept. */
  cloneUrl: string;
  /** The same address without the credential, left as the checkout's remote. */
  publicUrl: string;
  /** Secrets to blank out of any error message (the token). */
  secrets: string[];
  /** Branches to read, best first; the first that exists is used, else the main branch. */
  branches?: string[];
  timeoutMs?: number;
}

export interface Sandbox {
  checkout(request: CheckoutRequest): Promise<Checkout>;
}

export class SandboxError extends Error {
  constructor(
    public readonly code: 'clone_failed' | 'timeout',
    message: string,
  ) {
    super(message);
    this.name = 'SandboxError';
  }
}

const BRANCH = /^(?!-)[\w./-]{1,200}$/;

/** The first preferred branch the repository has (one ls-remote), else null for its main. */
async function pickBranch(
  request: CheckoutRequest,
  env: Record<string, string>,
): Promise<string | null> {
  const wanted = (request.branches ?? []).filter((b) => BRANCH.test(b) && !b.includes('..'));
  if (wanted.length === 0) return null;
  const { stdout } = await run(
    'git',
    ['-c', 'credential.helper=', 'ls-remote', '--heads', request.cloneUrl],
    { env, timeout: 30_000, maxBuffer: 16 * 1024 * 1024 },
  );
  const heads = new Set(
    stdout
      .split('\n')
      .map((l) => l.split('\trefs/heads/')[1]?.trim())
      .filter((b): b is string => Boolean(b)),
  );
  return wanted.find((b) => heads.has(b)) ?? null;
}

const scrub = (text: string, secrets: string[]) =>
  secrets.filter(Boolean).reduce((t, s) => t.split(s).join('***'), text);

export class LocalSandbox implements Sandbox {
  constructor(private readonly options: { root?: string } = {}) {}

  async checkout(request: CheckoutRequest): Promise<Checkout> {
    const base = await mkdtemp(join(this.options.root ?? tmpdir(), 'aiw-code-'));
    const dir = join(base, 'repo');
    const home = join(base, 'home');
    let cleaned = false;
    const cleanup = async () => {
      if (cleaned) return;
      cleaned = true;
      await rm(base, { recursive: true, force: true });
    };
    // Git with no prompts, no user config, and no credential helpers that could keep the token.
    const env = {
      PATH: process.env.PATH ?? '/usr/bin:/bin',
      HOME: base,
      GIT_TERMINAL_PROMPT: '0',
      GIT_CONFIG_NOSYSTEM: '1',
      GIT_CONFIG_GLOBAL: '/dev/null',
    };
    const timeout = request.timeoutMs ?? 120_000;
    try {
      const branch = await pickBranch(request, env);
      await run(
        'git',
        [
          '-c',
          'credential.helper=',
          'clone',
          '--depth',
          '1',
          '--single-branch',
          '--no-tags',
          '--quiet',
          ...(branch ? ['--branch', branch] : []),
          request.cloneUrl,
          dir,
        ],
        { env, timeout, maxBuffer: 1024 * 1024 },
      );
      // The credential must not stay in the checkout the agent can read.
      await run('git', ['-C', dir, 'remote', 'set-url', 'origin', request.publicUrl], {
        env,
        timeout: 10_000,
      });
      await run('mkdir', ['-p', home], { env, timeout: 10_000 });
      const { stdout } = await run('git', ['-C', dir, 'rev-parse', 'HEAD'], {
        env,
        timeout: 10_000,
      });
      return { dir, home, commit: stdout.trim() || null, branch, cleanup };
    } catch (err) {
      await cleanup();
      const e = err as { killed?: boolean; stderr?: string; message?: string };
      if (e.killed) throw new SandboxError('timeout', 'Cloning the repository took too long');
      const detail = scrub(`${e.stderr ?? ''} ${e.message ?? ''}`, request.secrets)
        .replace(/\s+/g, ' ')
        .trim()
        .slice(0, 400);
      throw new SandboxError('clone_failed', `Could not clone the repository: ${detail}`);
    }
  }
}
