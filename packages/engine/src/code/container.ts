import { execFile, spawn } from 'node:child_process';
import { existsSync, rmSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

/**
 * Containers for ticket work: where a repository's own code runs (installing dependencies,
 * lint, tests). Each command runs in a fresh container that only sees the checkout:
 * - no secrets: nothing from this service's environment is passed in;
 * - network only to install dependencies; checks run with no network at all;
 * - an unprivileged user, every capability dropped, no privilege escalation, limits on CPU,
 *   memory and processes, and a time limit after which the container is removed;
 * - the checkout's .git folder is read-only inside, so project code cannot plant git hooks or
 *   config that would later run on this machine;
 * - the project's keys (secret files and environment values) are mounted read-only from
 *   outside the checkout, only for the steps they are meant for (a secret file covers the
 *   repository's own file inside the container only);
 * - dependencies live in a volume for the session (not in the checkout), the package caches
 *   in a volume per organization; the session's volumes are removed at the end.
 */

export interface ContainerRun {
  /** The checkout, mounted at /work. */
  dir: string;
  image: string;
  command: string;
  network: boolean;
  timeoutMs: number;
  /** Files on this machine mounted read-only for this run: a path in the checkout, or absolute. */
  mounts?: { source: string; target: string }[];
  /** Environment values for this run, from a file on this machine (NAME=value lines). */
  envFile?: string;
}

export interface ContainerResult {
  ok: boolean;
  exitCode: number | null;
  timedOut: boolean;
  /** The end of the output (stdout and stderr together). */
  output: string;
  durationMs: number;
}

export interface WorkContainers {
  /** The Docker version, or null when Docker cannot be used. */
  available(): Promise<string | null>;
  /** Pull the image if needed and create the session's volumes. */
  prepare(session: WorkSession): Promise<void>;
  run(session: WorkSession, run: ContainerRun): Promise<ContainerResult>;
  /** Remove the session's containers and volumes. Safe to call twice. */
  dispose(session: WorkSession): Promise<void>;
}

export interface WorkSession {
  /** A short unique id (the code session id). */
  id: string;
  orgId: string;
  image: string;
}

export class ContainerError extends Error {
  constructor(
    public readonly code: 'unavailable' | 'image' | 'failed',
    message: string,
  ) {
    super(message);
    this.name = 'ContainerError';
  }
}

const OUTPUT_TAIL = 6000;
const UID = '1000:1000';
const safe = (s: string) =>
  s
    .replace(/[^a-z0-9]/gi, '')
    .slice(0, 24)
    .toLowerCase();

export class DockerContainers implements WorkContainers {
  private readonly docker: string;
  private readonly env: NodeJS.ProcessEnv;
  private counter = 0;

  constructor(
    private readonly options: {
      /** The docker binary (default: "docker" on PATH). */
      docker?: string;
      cpus?: number;
      memoryMb?: number;
    } = {},
  ) {
    this.docker = options.docker || findDocker();
    // Docker's credential helpers sit next to its binary; they must be on PATH for pulls.
    const bin = this.docker.includes('/') ? dirname(this.docker) : null;
    this.env = { ...process.env, PATH: [bin, process.env.PATH].filter(Boolean).join(':') };
  }

  private exec(args: string[], timeout: number) {
    return execFileAsync(this.docker, args, { timeout, env: this.env, maxBuffer: 4 * 1024 * 1024 });
  }

  private volumes(session: WorkSession) {
    return {
      modules: `aiw-work-${safe(session.id)}-modules`,
      cache: `aiw-cache-${safe(session.orgId)}`,
    };
  }

  async available(): Promise<string | null> {
    try {
      const { stdout } = await this.exec(['version', '--format', '{{.Server.Version}}'], 15_000);
      return stdout.trim() || null;
    } catch {
      return null;
    }
  }

  async prepare(session: WorkSession): Promise<void> {
    if (!(await this.available())) {
      throw new ContainerError('unavailable', 'Docker is not running on the worker machine');
    }
    try {
      await this.exec(['image', 'inspect', session.image], 15_000);
    } catch {
      try {
        await this.exec(['pull', '--quiet', session.image], 600_000);
      } catch (err) {
        const e = err as { stderr?: string };
        throw new ContainerError(
          'image',
          `Could not pull the image ${session.image}: ${(e.stderr ?? '').trim().slice(0, 300)}`,
        );
      }
    }
    const v = this.volumes(session);
    for (const name of [v.modules, v.cache]) {
      await this.exec(['volume', 'create', name], 15_000);
    }
    // New volumes belong to root: hand them to the unprivileged user once.
    await this.exec(
      [
        'run',
        '--rm',
        '--network',
        'none',
        '--cap-drop',
        'ALL',
        '--cap-add',
        'CHOWN',
        '--user',
        '0:0',
        '-v',
        `${v.modules}:/m`,
        '-v',
        `${v.cache}:/c`,
        session.image,
        'chown',
        UID,
        '/m',
        '/c',
      ],
      60_000,
    ).catch((err: unknown) => {
      const e = err as { stderr?: string };
      throw new ContainerError(
        'failed',
        `Could not prepare the work volumes: ${(e.stderr ?? '').trim().slice(0, 300)}`,
      );
    });
  }

  run(session: WorkSession, run: ContainerRun): Promise<ContainerResult> {
    const v = this.volumes(session);
    const name = `aiw-work-${safe(session.id)}-${++this.counter}`;
    const args = [
      'run',
      '--rm',
      '--name',
      name,
      '--init',
      '--network',
      run.network ? 'bridge' : 'none',
      '--cap-drop',
      'ALL',
      '--security-opt',
      'no-new-privileges',
      '--pids-limit',
      '1024',
      '--cpus',
      String(this.options.cpus ?? 2),
      '--memory',
      `${this.options.memoryMb ?? 4096}m`,
      '--user',
      UID,
      '--tmpfs',
      '/tmp:rw,exec,size=1g',
      '-v',
      `${run.dir}:/work`,
      '-v',
      `${run.dir}/.git:/work/.git:ro`,
      '-v',
      `${v.modules}:/work/node_modules`,
      '-v',
      `${v.cache}:/cache`,
      ...(run.mounts ?? []).flatMap((m) => [
        '-v',
        `${m.source}:${m.target.startsWith('/') ? m.target : `/work/${m.target}`}:ro`,
      ]),
      ...(run.envFile ? ['--env-file', run.envFile] : []),
      '-w',
      '/work',
      // Only these: never anything from this service's own environment.
      ...[
        'CI=true',
        'HOME=/cache/home',
        'HUSKY=0',
        'NEXT_TELEMETRY_DISABLED=1',
        'COREPACK_ENABLE_DOWNLOAD_PROMPT=0',
        'COREPACK_HOME=/cache/corepack',
        'npm_config_cache=/cache/npm',
        'npm_config_update_notifier=false',
        'npm_config_store_dir=/cache/pnpm',
        'YARN_CACHE_FOLDER=/cache/yarn',
      ].flatMap((e) => ['-e', e]),
      run.image,
      'sh',
      '-c',
      run.command,
    ];
    // Docker creates a mount point that does not exist; remove those afterwards.
    const placeholders = (run.mounts ?? [])
      .filter((m) => !m.target.startsWith('/'))
      .map((m) => join(run.dir, m.target))
      .filter((p) => !existsSync(p));
    const started = performance.now();
    return new Promise<ContainerResult>((resolve) => {
      let output = '';
      let timedOut = false;
      const child = spawn(this.docker, args, { stdio: ['ignore', 'pipe', 'pipe'], env: this.env });
      const keep = (chunk: Buffer) => {
        output = (output + chunk.toString('utf8')).slice(-OUTPUT_TAIL * 2);
      };
      child.stdout.on('data', keep);
      child.stderr.on('data', keep);
      const timer = setTimeout(() => {
        timedOut = true;
        // Stopping the client does not stop the container: remove it.
        void this.exec(['rm', '-f', name], 30_000).catch(() => undefined);
        child.kill('SIGKILL');
      }, run.timeoutMs);
      const done = (exitCode: number | null) => {
        clearTimeout(timer);
        resolve({
          ok: !timedOut && exitCode === 0,
          exitCode,
          timedOut,
          output: output.slice(-OUTPUT_TAIL),
          durationMs: Math.round(performance.now() - started),
        });
      };
      child.on('error', (err) => {
        output += `\n${err.message}`;
        done(null);
      });
      child.on('close', (code) => done(code));
    }).finally(() => {
      for (const p of placeholders) rmSync(p, { force: true });
    });
  }

  async dispose(session: WorkSession): Promise<void> {
    const v = this.volumes(session);
    const { stdout } = await this.exec(
      ['ps', '-aq', '--filter', `name=aiw-work-${safe(session.id)}-`],
      15_000,
    ).catch(() => ({ stdout: '' }));
    const ids = stdout.split('\n').filter(Boolean);
    if (ids.length > 0) {
      await this.exec(['rm', '-f', ...ids], 30_000).catch(() => undefined);
    }
    await this.exec(['volume', 'rm', '-f', v.modules], 30_000).catch(() => undefined);
  }
}

/** Docker on PATH, else Docker Desktop's own copy on a Mac. */
export function findDocker(): string {
  for (const dir of (process.env.PATH ?? '').split(':')) {
    if (dir && existsSync(`${dir}/docker`)) return `${dir}/docker`;
  }
  const desktop = '/Applications/Docker.app/Contents/Resources/bin/docker';
  return existsSync(desktop) ? desktop : 'docker';
}
