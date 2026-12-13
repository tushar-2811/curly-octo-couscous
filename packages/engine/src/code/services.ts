/**
 * Test services: the databases a backend's tests need (Postgres, MySQL, Redis, MongoDB),
 * started for one piece of work next to the checks and thrown away after. They have no
 * network to the outside, keep their data in memory, and share one localhost with the checks;
 * the checks get the usual URLs for them (DATABASE_URL, REDIS_URL…), which win over any key
 * of the same name, so tests can never reach a real database.
 *
 * Which ones a repository needs is worked out from its files (dependencies, docker-compose,
 * .env.example) unless an admin sets them on the repository.
 */
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { RepoBuild, ServiceKind } from '@aiw/db';
import type { RunningContainer, WorkContainers, WorkSession } from './container';

export type { ServiceKind };

export const SERVICE_KINDS: readonly ServiceKind[] = ['postgres', 'mysql', 'redis', 'mongo'];

export interface ServiceSpec {
  label: string;
  image: string;
  /** The service container's own settings. */
  env: Record<string, string>;
  /** Where it keeps its data: in memory (tmpfs), discarded with the container. */
  dataDir: string;
  /** Run inside it until it succeeds: the service is ready. */
  ready: string[];
  /** What the checks get to reach it. */
  vars: Record<string, string>;
  /** A URL in .env.example with this scheme means the service. */
  scheme: RegExp;
}

const USER = 'test';
const PASSWORD = 'test';
const DB = 'test';

export const SERVICES: Record<ServiceKind, ServiceSpec> = {
  postgres: {
    label: 'Postgres 16',
    image: 'postgres:16-alpine',
    env: { POSTGRES_USER: USER, POSTGRES_PASSWORD: PASSWORD, POSTGRES_DB: DB },
    dataDir: '/var/lib/postgresql/data',
    ready: ['pg_isready', '-h', '127.0.0.1', '-U', USER, '-d', DB],
    vars: {
      DATABASE_URL: `postgres://${USER}:${PASSWORD}@127.0.0.1:5432/${DB}`,
      POSTGRES_URL: `postgres://${USER}:${PASSWORD}@127.0.0.1:5432/${DB}`,
      PGHOST: '127.0.0.1',
      PGPORT: '5432',
      PGUSER: USER,
      PGPASSWORD: PASSWORD,
      PGDATABASE: DB,
    },
    scheme: /^postgres(ql)?:\/\//i,
  },
  mysql: {
    label: 'MySQL 8.4',
    image: 'mysql:8.4',
    env: {
      MYSQL_ROOT_PASSWORD: PASSWORD,
      MYSQL_DATABASE: DB,
      MYSQL_USER: USER,
      MYSQL_PASSWORD: PASSWORD,
    },
    dataDir: '/var/lib/mysql',
    ready: ['mysqladmin', 'ping', '-h', '127.0.0.1', `-u${USER}`, `-p${PASSWORD}`, '--silent'],
    vars: {
      DATABASE_URL: `mysql://${USER}:${PASSWORD}@127.0.0.1:3306/${DB}`,
      MYSQL_URL: `mysql://${USER}:${PASSWORD}@127.0.0.1:3306/${DB}`,
      MYSQL_HOST: '127.0.0.1',
      MYSQL_PORT: '3306',
      MYSQL_USER: USER,
      MYSQL_PASSWORD: PASSWORD,
      MYSQL_DATABASE: DB,
    },
    scheme: /^mysql:\/\//i,
  },
  redis: {
    label: 'Redis 7',
    image: 'redis:7-alpine',
    env: {},
    dataDir: '/data',
    ready: ['redis-cli', '-h', '127.0.0.1', 'ping'],
    vars: { REDIS_URL: 'redis://127.0.0.1:6379', REDIS_HOST: '127.0.0.1', REDIS_PORT: '6379' },
    scheme: /^rediss?:\/\//i,
  },
  mongo: {
    label: 'MongoDB 7',
    image: 'mongo:7',
    env: {},
    dataDir: '/data/db',
    ready: ['mongosh', '--quiet', '--eval', 'db.runCommand({ ping: 1 }).ok'],
    vars: {
      MONGODB_URI: `mongodb://127.0.0.1:27017/${DB}`,
      MONGO_URL: `mongodb://127.0.0.1:27017/${DB}`,
      MONGODB_URL: `mongodb://127.0.0.1:27017/${DB}`,
    },
    scheme: /^mongodb(\+srv)?:\/\//i,
  },
};

const DEPENDENCIES: Record<string, ServiceKind> = {
  pg: 'postgres',
  postgres: 'postgres',
  'pg-promise': 'postgres',
  slonik: 'postgres',
  mysql: 'mysql',
  mysql2: 'mysql',
  mariadb: 'mysql',
  ioredis: 'redis',
  redis: 'redis',
  bullmq: 'redis',
  bull: 'redis',
  mongoose: 'mongo',
  mongodb: 'mongo',
};

const PRISMA_PROVIDERS: Record<string, ServiceKind> = {
  postgresql: 'postgres',
  postgres: 'postgres',
  cockroachdb: 'postgres',
  mysql: 'mysql',
  mongodb: 'mongo',
};

const COMPOSE_FILES = ['docker-compose.yml', 'docker-compose.yaml', 'compose.yml', 'compose.yaml'];
const ENV_FILES = ['.env.example', '.env.sample', '.env.template', '.env.test.example'];

export interface ResolvedServices {
  /** The services the checks get, in a fixed order. */
  kinds: ServiceKind[];
  /** Where each detected one came from ("package.json: pg"); empty when set by an admin. */
  from: Partial<Record<ServiceKind, string>>;
  /** Set on the repository by an admin, rather than detected. */
  fromSettings: boolean;
  /** Other variable names from .env.example that point at a service ("DB_URL"). */
  extraVars: Record<string, ServiceKind>;
}

async function read(dir: string, file: string): Promise<string | null> {
  return readFile(join(dir, file), 'utf8').catch(() => null);
}

/** The test services a checkout needs: the admin's setting, else what its files show. */
export async function resolveServices(
  dir: string,
  settings: RepoBuild | null | undefined,
): Promise<ResolvedServices> {
  const from: Partial<Record<ServiceKind, string>> = {};
  const extraVars: Record<string, ServiceKind> = {};
  const add = (kind: ServiceKind, why: string) => {
    from[kind] ??= why;
  };

  const pkgText = await read(dir, 'package.json');
  if (pkgText) {
    try {
      const pkg = JSON.parse(pkgText) as {
        dependencies?: Record<string, string>;
        devDependencies?: Record<string, string>;
      };
      const deps = { ...pkg.devDependencies, ...pkg.dependencies };
      for (const name of Object.keys(deps)) {
        const kind = DEPENDENCIES[name];
        if (kind) add(kind, `package.json: ${name}`);
      }
      if (deps['@prisma/client'] || deps.prisma) {
        const schema = await read(dir, 'prisma/schema.prisma');
        const provider = schema?.match(/datasource\s+\w+\s*\{[^}]*?provider\s*=\s*"([a-z]+)"/)?.[1];
        const kind = provider ? PRISMA_PROVIDERS[provider] : undefined;
        if (kind) add(kind, `prisma/schema.prisma: ${provider}`);
      }
    } catch {
      // Not JSON: the build notes say so.
    }
  }

  for (const file of COMPOSE_FILES) {
    const text = await read(dir, file);
    if (!text) continue;
    for (const m of text.matchAll(/^\s*image:\s*['"]?([^\s'"#]+)/gm)) {
      const image = m[1]!.toLowerCase().replace(/^.*\//, '');
      const kind: ServiceKind | null = /^(postgres|postgis|timescale)/.test(image)
        ? 'postgres'
        : /^(mysql|mariadb|percona)/.test(image)
          ? 'mysql'
          : /^(redis|valkey|keydb)/.test(image)
            ? 'redis'
            : /^mongo/.test(image)
              ? 'mongo'
              : null;
      if (kind) add(kind, `${file}: ${m[1]}`);
    }
  }

  for (const file of ENV_FILES) {
    const text = await read(dir, file);
    if (!text) continue;
    for (const line of text.split('\n')) {
      const m = line.match(/^\s*(?:export\s+)?([A-Z][A-Z0-9_]*)\s*=\s*['"]?([^'"\s#]*)/);
      if (!m) continue;
      const [, name, value] = m as unknown as [string, string, string];
      const kind = SERVICE_KINDS.find((k) => SERVICES[k].scheme.test(value));
      if (kind) {
        add(kind, `${file}: ${name}`);
        if (!(name in SERVICES[kind].vars)) extraVars[name] = kind;
      } else if (/^REDIS_(URL|HOST)$/.test(name)) {
        add('redis', `${file}: ${name}`);
      } else if (/^MONGO(DB)?_(URL|URI)$/.test(name)) {
        add('mongo', `${file}: ${name}`);
      }
    }
  }

  if (settings?.services) {
    const kinds = SERVICE_KINDS.filter((k) => settings.services!.includes(k));
    return {
      kinds,
      from: {},
      fromSettings: true,
      extraVars: Object.fromEntries(Object.entries(extraVars).filter(([, k]) => kinds.includes(k))),
    };
  }
  return {
    kinds: SERVICE_KINDS.filter((k) => from[k]),
    from,
    fromSettings: false,
    extraVars,
  };
}

/** What the checks get (NAME=value): each service's usual variables, and the .env.example names. */
export function serviceEnv(
  kinds: ServiceKind[],
  extraVars: Record<string, ServiceKind> = {},
): string[] {
  const vars: Record<string, string> = {};
  // Reversed, so the first service wins a shared name (DATABASE_URL: Postgres over MySQL).
  for (const kind of [...kinds].reverse()) Object.assign(vars, SERVICES[kind].vars);
  for (const [name, kind] of Object.entries(extraVars)) {
    if (kinds.includes(kind)) vars[name] = Object.values(SERVICES[kind].vars)[0]!;
  }
  return Object.entries(vars).map(([k, v]) => `${k}=${v}`);
}

/** "Postgres 16 and Redis 7". */
export function serviceLabels(kinds: ServiceKind[]): string[] {
  return kinds.map((k) => SERVICES[k].label);
}

/** The services running for a piece of work: the network the checks join, and their variables. */
export interface StartedServices {
  /** The container whose localhost the checks share; null when there are no services. */
  network: string | null;
  /** NAME=value for the checks. */
  env: string[];
  running: RunningContainer[];
}

/**
 * Start the services, one after another on one shared localhost (the first one's network,
 * which has no way out). Throws ContainerError when one does not start; the ones already
 * running are removed with the session.
 */
export async function startServices(
  containers: WorkContainers,
  session: WorkSession,
  build: { services: { kind: ServiceKind }[]; serviceVars: Record<string, ServiceKind> },
  timeoutMs = 120_000,
): Promise<StartedServices> {
  const kinds = build.services.map((s) => s.kind);
  const running: RunningContainer[] = [];
  for (const kind of kinds) {
    const spec = SERVICES[kind];
    running.push(
      await containers.startService(session, {
        key: kind,
        label: spec.label,
        image: spec.image,
        env: spec.env,
        dataDir: spec.dataDir,
        ready: spec.ready,
        ...(running[0] ? { joinNetworkOf: running[0].name } : {}),
        timeoutMs,
      }),
    );
  }
  return {
    network: running[0]?.name ?? null,
    env: kinds.length > 0 ? serviceEnv(kinds, build.serviceVars) : [],
    running,
  };
}
