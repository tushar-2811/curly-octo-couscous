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
  /** Folders on this machine mounted writable (absolute targets): where a run leaves files. */
  outputs?: { source: string; target: string }[];
  /** Share this running container's network (its localhost) instead of `network`. */
  joinNetworkOf?: string;
  /** More environment values (NAME=value), for the run's own settings: never keys. */
  env?: string[];
}

/** A database for the checks (services.ts): its own image and settings, data in memory. */
export interface ServiceRun {
  /** Short and unique in the session: "postgres". */
  key: string;
  label: string;
  image: string;
  env: Record<string, string>;
  /** Kept in memory (tmpfs), gone with the container. */
  dataDir: string;
  /** Run inside it until it succeeds. */
  ready: string[];
  /** Share this running container's network (one localhost for all); else no network. */
  joinNetworkOf?: string;
  /** How long it may take to be ready. */
  timeoutMs: number;
}

/** A container left running (an app being served): its logs, and a way to stop it. */
export interface RunningContainer {
  name: string;
  /** The end of its output so far. */
  logs(): Promise<string>;
  stop(): Promise<void>;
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
  /** Start a container in the background, under the same rules as `run`. */
  start(session: WorkSession, run: ContainerRun): Promise<RunningContainer>;
  /**
   * Start a database for the checks and wait until it answers. It never has network to the
   * outside; the session's dispose removes it.
   */
  startService(session: WorkSession, service: ServiceRun): Promise<RunningContainer>;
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
/**
 * The unprivileged user project code runs as. On Linux it is the worker's own user, so the
 * checkout it created (private to it) is readable and writable inside the container, and it
 * can clean up what the project wrote; the worker image's user is 1000 (node). Elsewhere
 * (Docker Desktop shares files with every user) a fixed 1000.
 */
export function containerUser(
  platform: NodeJS.Platform = process.platform,
  ids: { uid?: number; gid?: number } = { uid: process.getuid?.(), gid: process.getgid?.() },
): string {
  // Never root: a worker running as root still runs project code as 1000.
  if (platform === 'linux' && ids.uid !== undefined && ids.gid !== undefined && ids.uid !== 0) {
    return `${ids.uid}:${ids.gid}`;
  }
  return '1000:1000';
}
const UID = containerUser();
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
      /** The network for installing dependencies (default: Docker's bridge). */
      installNetwork?: string;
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

  /** Does the install network exist? (A missing one fails every install.) */
  async installNetworkReady(): Promise<boolean> {
    const name = this.options.installNetwork ?? 'bridge';
    try {
      await this.exec(['network', 'inspect', '--format', '{{.Name}}', name], 15_000);
      return true;
    } catch {
      return false;
    }
  }

  async prepare(session: WorkSession): Promise<void> {
    if (!(await this.available())) {
      throw new ContainerError('unavailable', 'Docker is not running on the worker machine');
    }
    if (!(await this.installNetworkReady())) {
      throw new ContainerError(
        'unavailable',
        `The Docker network for installing dependencies (${this.options.installNetwork ?? 'bridge'}) doesn't exist on the worker machine`,
      );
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

  /** The `docker run` arguments after "run": the same rules for every container. */
  private runArgs(session: WorkSession, run: ContainerRun, name: string): string[] {
    const v = this.volumes(session);
    return [
      '--name',
      name,
      '--init',
      '--network',
      run.joinNetworkOf
        ? `container:${run.joinNetworkOf}`
        : run.network
          ? (this.options.installNetwork ?? 'bridge')
          : 'none',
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
      ...(run.outputs ?? []).flatMap((m) => ['-v', `${m.source}:${m.target}:rw`]),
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
        ...(run.env ?? []),
      ].flatMap((e) => ['-e', e]),
      run.image,
      'sh',
      '-c',
      run.command,
    ];
  }

  async start(session: WorkSession, run: ContainerRun): Promise<RunningContainer> {
    const name = `aiw-work-${safe(session.id)}-${++this.counter}`;
    try {
      await this.exec(['run', '--detach', ...this.runArgs(session, run, name)], 60_000);
    } catch (err) {
      const e = err as { stderr?: string };
      throw new ContainerError(
        'failed',
        `Could not start the container: ${(e.stderr ?? '').trim().slice(0, 300)}`,
      );
    }
    return {
      name,
      logs: async () => {
        const out = await this.exec(['logs', '--tail', '200', name], 15_000).catch(
          (err: unknown) => err as { stdout?: string; stderr?: string },
        );
        return `${out.stdout ?? ''}${out.stderr ?? ''}`.slice(-OUTPUT_TAIL);
      },
      stop: async () => {
        await this.exec(['rm', '-f', name], 30_000).catch(() => undefined);
      },
    };
  }

  async startService(session: WorkSession, service: ServiceRun): Promise<RunningContainer> {
    const name = `aiw-work-${safe(session.id)}-svc-${safe(service.key)}`;
    const fail = (why: string) =>
      new ContainerError('failed', `${service.label} for the tests didn't start: ${why}`);
    try {
      await this.exec(['image', 'inspect', service.image], 15_000);
    } catch {
      await this.exec(['pull', '--quiet', service.image], 600_000).catch((err: unknown) => {
        throw fail(
          `could not pull ${service.image} (${((err as { stderr?: string }).stderr ?? '').trim().slice(0, 200)})`,
        );
      });
    }
    // Official database images start as root to set up their data folder, then drop to their
    // own user: they keep only the capabilities that takes, and no network to the outside.
    const args = [
      'run',
      '--detach',
      '--name',
      name,
      '--network',
      service.joinNetworkOf ? `container:${service.joinNetworkOf}` : 'none',
      '--cap-drop',
      'ALL',
      ...['CHOWN', 'SETUID', 'SETGID', 'FOWNER', 'DAC_OVERRIDE'].flatMap((c) => ['--cap-add', c]),
      '--security-opt',
      'no-new-privileges',
      '--pids-limit',
      '512',
      '--cpus',
      '1',
      '--memory',
      '1024m',
      '--tmpfs',
      `${service.dataDir}:rw,size=1g`,
      ...Object.entries(service.env).flatMap(([k, v]) => ['-e', `${k}=${v}`]),
      service.image,
    ];
    try {
      await this.exec(args, 60_000);
    } catch (err) {
      throw fail(((err as { stderr?: string }).stderr ?? '').trim().slice(0, 300));
    }
    const logs = async () => {
      const out = await this.exec(['logs', '--tail', '60', name], 15_000).catch(
        (err: unknown) => err as { stdout?: string; stderr?: string },
      );
      return `${out.stdout ?? ''}${out.stderr ?? ''}`.slice(-OUTPUT_TAIL);
    };
    const stop = async () => {
      await this.exec(['rm', '-f', name], 30_000).catch(() => undefined);
    };
    const deadline = Date.now() + service.timeoutMs;
    for (;;) {
      const ok = await this.exec(['exec', name, ...service.ready], 15_000).then(
        () => true,
        () => false,
      );
      if (ok) return { name, logs, stop };
      const running = await this.exec(['inspect', '-f', '{{.State.Running}}', name], 15_000)
        .then((r) => r.stdout.trim() === 'true')
        .catch(() => false);
      if (!running || Date.now() > deadline) {
        const tail = (await logs()).split('\n').slice(-8).join('\n').trim();
        await stop();
        throw fail(
          `${running ? 'it was not ready in time' : 'it stopped'}${tail ? `. Its last output:\n${tail}` : ''}`,
        );
      }
      await new Promise((r) => setTimeout(r, 1000));
    }
  }

  run(session: WorkSession, run: ContainerRun): Promise<ContainerResult> {
    const name = `aiw-work-${safe(session.id)}-${++this.counter}`;
    const args = ['run', '--rm', ...this.runArgs(session, run, name)];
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
