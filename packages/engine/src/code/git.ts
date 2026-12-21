import { execFile } from 'node:child_process';
import { rm } from 'node:fs/promises';
import { join } from 'node:path';
import { promisify } from 'node:util';

const run = promisify(execFile);

/**
 * Git in a ticket work checkout, run by our code on this machine (never by the agent or the
 * project). Every call ignores the checkout's hooks, fsmonitor and credential helpers, so
 * nothing in the repository can make git run its code here; the push address with the
 * credential is passed once on the command line and never written to the checkout.
 */

const SAFE = [
  '-c',
  'core.hooksPath=/dev/null',
  '-c',
  'core.fsmonitor=false',
  '-c',
  'credential.helper=',
  '-c',
  'commit.gpgsign=false',
];

export function gitEnv(home: string): Record<string, string> {
  return {
    PATH: process.env.PATH ?? '/usr/bin:/bin',
    HOME: home,
    GIT_TERMINAL_PROMPT: '0',
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_CONFIG_GLOBAL: '/dev/null',
  };
}

async function git(dir: string, home: string, args: string[], timeout = 30_000) {
  const { stdout } = await run('git', [...SAFE, '-C', dir, ...args], {
    env: gitEnv(home),
    timeout,
    maxBuffer: 32 * 1024 * 1024,
  });
  return stdout;
}

export class GitWorkError extends Error {
  constructor(
    public readonly code: 'push_failed' | 'git_failed',
    message: string,
  ) {
    super(message);
    this.name = 'GitWorkError';
  }
}

const BRANCH_PART = /[^A-Za-z0-9._-]+/g;

/** The employee's own branch for a ticket: feature/PF-12-nova. */
export function workBranchName(issueKey: string, employeeName: string): string {
  const who =
    employeeName
      .toLowerCase()
      .replace(BRANCH_PART, '-')
      .replace(/^-+|-+$/g, '') || 'ai';
  const key = issueKey.replace(BRANCH_PART, '-');
  return `feature/${key}-${who}`.slice(0, 120);
}

export async function startBranch(dir: string, home: string, branch: string): Promise<void> {
  await git(dir, home, ['checkout', '--quiet', '-B', branch]);
}

export interface ChangedFile {
  path: string;
  /** A added, M modified, D deleted, R renamed. */
  status: string;
  added: number;
  removed: number;
}

export interface ChangeReview {
  files: ChangedFile[];
  added: number;
  removed: number;
  /** Paths left out of the commit, with why. */
  dropped: { path: string; why: string }[];
  /** Reasons the change cannot be committed at all. */
  problems: string[];
}

/** Never committed by an AI employee: secrets, dependencies, CI and deploy settings. */
const BLOCKED: { pattern: RegExp; why: string }[] = [
  { pattern: /(^|\/)node_modules\//, why: 'installed dependencies' },
  { pattern: /(^|\/)\.env(\.|$)/, why: 'environment file' },
  { pattern: /\.(pem|key|p12|pfx|keystore|jks)$/i, why: 'key file' },
  { pattern: /(^|\/)id_(rsa|ed25519|ecdsa)/, why: 'key file' },
  { pattern: /(^|\/)\.npmrc$|(^|\/)\.yarnrc/, why: 'package registry settings' },
  { pattern: /^bitbucket-pipelines\.yml$/, why: 'CI settings' },
  { pattern: /^\.github\/workflows\//, why: 'CI settings' },
  { pattern: /^\.gitlab-ci\.yml$|^Jenkinsfile$|^\.circleci\//, why: 'CI settings' },
  { pattern: /^\.husky\/|^\.git(hooks|modules)?(\/|$)/, why: 'git hooks or submodules' },
];

const SECRET_LINES = [
  /-----BEGIN [A-Z ]*PRIVATE KEY-----/,
  /\bAKIA[0-9A-Z]{16}\b/,
  /\bATATT[A-Za-z0-9_=-]{20,}/,
  /\bgh[pousr]_[A-Za-z0-9]{30,}/,
  /\bsk-[A-Za-z0-9_-]{30,}/,
  /\bxox[baprs]-[A-Za-z0-9-]{10,}/,
  /\bAIza[0-9A-Za-z_-]{30,}/,
  /\bfigd_[A-Za-z0-9_-]{20,}/,
];

export const WORK_LIMITS = { files: 40, lines: 2000 };

/**
 * Stage what the agent changed and check it against the rules: blocked paths are left out,
 * symbolic links and secrets stop the commit, and so does a change that is too large.
 */
export async function reviewChanges(
  dir: string,
  home: string,
  /** More paths never to commit: the project's secret files. */
  secretFiles: string[] = [],
): Promise<ChangeReview> {
  await git(dir, home, ['add', '--all']);
  const dropped: ChangeReview['dropped'] = [];
  const problems: string[] = [];

  const staged = (await git(dir, home, ['diff', '--cached', '--name-status', '-z', '--no-renames']))
    .split('\0')
    .filter(Boolean);
  const entries: { status: string; path: string }[] = [];
  for (let i = 0; i + 1 < staged.length; i += 2) {
    entries.push({ status: staged[i]!, path: staged[i + 1]! });
  }
  for (const e of entries) {
    const rule = secretFiles.includes(e.path)
      ? { why: 'secret file' }
      : BLOCKED.find((b) => b.pattern.test(e.path));
    if (rule) {
      dropped.push({ path: e.path, why: rule.why });
      await git(dir, home, ['reset', '--quiet', '--', e.path]);
    }
  }

  // Symbolic links could point anywhere on this machine: never committed.
  const modes = await git(dir, home, ['diff', '--cached', '--raw', '-z', '--no-renames']);
  for (const part of modes.split('\0:').map((p) => p.replace(/^:/, ''))) {
    const [meta, path] = part.split('\0');
    if (meta && path && meta.split(' ')[1] === '120000')
      problems.push(`${path} is a symbolic link`);
  }

  const numstat = (await git(dir, home, ['diff', '--cached', '--numstat', '-z', '--no-renames']))
    .split('\0')
    .filter(Boolean);
  const files: ChangedFile[] = [];
  for (const line of numstat) {
    const [a, r, ...rest] = line.split('\t');
    const path = rest.join('\t');
    if (!path) continue;
    files.push({
      path,
      status: entries.find((e) => e.path === path)?.status ?? 'M',
      added: a === '-' ? 0 : Number(a),
      removed: r === '-' ? 0 : Number(r),
    });
  }
  const added = files.reduce((n, f) => n + f.added, 0);
  const removed = files.reduce((n, f) => n + f.removed, 0);
  if (files.length > WORK_LIMITS.files) {
    problems.push(`it changes ${files.length} files (the limit is ${WORK_LIMITS.files})`);
  }
  if (added + removed > WORK_LIMITS.lines) {
    problems.push(`it changes ${added + removed} lines (the limit is ${WORK_LIMITS.lines})`);
  }

  if (files.length > 0) {
    const patch = await git(dir, home, ['diff', '--cached', '--unified=0', '--no-color']);
    let current = '';
    for (const line of patch.split('\n')) {
      if (line.startsWith('+++ b/')) current = line.slice(6);
      else if (line.startsWith('+') && SECRET_LINES.some((p) => p.test(line))) {
        problems.push(`${current} seems to contain a secret`);
      }
    }
  }
  return { files, added, removed, dropped, problems: [...new Set(problems)] };
}

/** Files changed in the working tree since the last commit, new ones included. */
export async function changedSinceHead(
  dir: string,
  home: string,
): Promise<{ path: string; status: 'added' | 'modified' | 'deleted' }[]> {
  const out = await git(dir, home, ['status', '--porcelain=v1', '-z', '--untracked-files=all']);
  const parts = out.split('\0').filter(Boolean);
  const files: { path: string; status: 'added' | 'modified' | 'deleted' }[] = [];
  for (let i = 0; i < parts.length; i++) {
    const code = parts[i]!.slice(0, 2);
    const path = parts[i]!.slice(3);
    // A rename names its old path next: skip it.
    if (code.includes('R') || code.includes('C')) i++;
    files.push({
      path,
      status:
        code === '??' || code.includes('A') ? 'added' : code.includes('D') ? 'deleted' : 'modified',
    });
  }
  return files;
}

/**
 * Put back every change outside `folder` (QA may write its tests only there): changed and
 * deleted files come back from the last commit, new files are removed. Returns the paths.
 */
export async function discardOutside(dir: string, home: string, folder: string): Promise<string[]> {
  const prefix = folder.replace(/\/+$/, '') + '/';
  const outside = (await changedSinceHead(dir, home)).filter((f) => !f.path.startsWith(prefix));
  for (const f of outside) {
    if (f.status === 'added') await rm(join(dir, f.path), { force: true, recursive: true });
    else await git(dir, home, ['checkout', 'HEAD', '--', f.path]);
  }
  return outside.map((f) => f.path);
}

/** A file's content in the last commit; null when it was not there. */
export async function fileAtHead(dir: string, home: string, path: string): Promise<string | null> {
  return git(dir, home, ['show', `HEAD:${path}`]).catch(() => null);
}

/** Commit the staged change as the employee and push its branch. Returns the commit. */
export async function commitAndPush(
  dir: string,
  home: string,
  input: {
    authorName: string;
    authorEmail: string;
    message: string;
    branch: string;
    pushUrl: string;
    secrets: string[];
    /**
     * Replace the branch (default). A revision of an open pull request does not: someone may
     * have pushed to it meanwhile, and their work is never overwritten.
     */
    force?: boolean;
  },
): Promise<string> {
  try {
    await git(dir, home, [
      '-c',
      `user.name=${input.authorName}`,
      '-c',
      `user.email=${input.authorEmail}`,
      'commit',
      '--quiet',
      '--no-verify',
      '-m',
      input.message,
    ]);
  } catch (err) {
    throw new GitWorkError('git_failed', `Could not commit: ${detail(err, input.secrets)}`);
  }
  const commit = (await git(dir, home, ['rev-parse', 'HEAD'])).trim();
  try {
    // Its own branch only, so replacing an earlier attempt of the same work is fine.
    await git(
      dir,
      home,
      [
        'push',
        '--quiet',
        ...(input.force === false ? [] : ['--force']),
        input.pushUrl,
        `HEAD:refs/heads/${input.branch}`,
      ],
      120_000,
    );
  } catch (err) {
    throw new GitWorkError(
      'push_failed',
      `Could not push ${input.branch}: ${detail(err, input.secrets)}`,
    );
  }
  return commit;
}

function detail(err: unknown, secrets: string[]): string {
  const e = err as { stderr?: string; message?: string };
  return secrets
    .filter(Boolean)
    .reduce((t, s) => t.split(s).join('***'), `${e.stderr ?? ''} ${e.message ?? ''}`)
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 400);
}

/** The checked-out branch's name (for the repository's main branch, its real name). */
export async function currentBranch(dir: string, home: string): Promise<string> {
  return (await git(dir, home, ['rev-parse', '--abbrev-ref', 'HEAD'])).trim();
}

/**
 * What a refused push most likely needs, in plain words (no credential in it). GitHub and
 * Bitbucket both answer 403 when the account may read a repository but not write to it.
 */
export function pushHint(detail: string, host: string): string {
  if (/denied|403|Write access to repository not granted|not allowed to push/i.test(detail)) {
    return host === 'github'
      ? 'the GitHub token can read the repository but may not push to it: edit the token and set Repository permissions, Contents to "Read and write" (and Pull requests to "Read and write"); for a classic token, the repo scope'
      : 'the Bitbucket API token can read the repository but may not push to it: create one with the write:repository and write:pullrequest scopes, and give the account write access to the repository';
  }
  if (/\[rejected\]|non-fast-forward|fetch first/i.test(detail)) {
    return "someone pushed to the branch while I was working, and I didn't want to overwrite their commits";
  }
  if (/protected branch|pre-receive hook declined|GH006|GH013/i.test(detail)) {
    return 'the repository refused the branch (a branch protection or push rule)';
  }
  if (
    /401|Authentication failed|could not read Username|Invalid username or password/i.test(detail)
  ) {
    return 'the code host did not accept the token (expired or revoked): reconnect the account';
  }
  return 'pushing the branch failed';
}

/**
 * Whether the account may push to the repository: a dry run of pushing a new branch, which
 * signs in to the code host exactly like a push and changes nothing there.
 */
export async function canPush(
  dir: string,
  home: string,
  input: { pushUrl: string; secrets: string[] },
): Promise<{ ok: true } | { ok: false; detail: string }> {
  try {
    await git(
      dir,
      home,
      [
        'push',
        '--dry-run',
        '--quiet',
        input.pushUrl,
        `HEAD:refs/heads/aiw-push-check-${Date.now().toString(36)}`,
      ],
      60_000,
    );
    return { ok: true };
  } catch (err) {
    return { ok: false, detail: detail(err, input.secrets) };
  }
}
