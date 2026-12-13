import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { RunningContainer, ServiceRun, WorkContainers } from './container';
import { resolveBuild } from './build';
import { resolveServices, serviceEnv, startServices } from './services';

describe('test services', () => {
  let dir = '';
  const repo = (files: Record<string, string>) => {
    dir = mkdtempSync(join(tmpdir(), 'aiw-services-'));
    for (const [f, t] of Object.entries(files)) {
      mkdirSync(join(dir, f, '..'), { recursive: true });
      writeFileSync(join(dir, f), t);
    }
    return dir;
  };
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  it('works out the databases from the dependencies', async () => {
    const r = await resolveServices(
      repo({
        'package.json': JSON.stringify({
          dependencies: { express: '4', pg: '8', ioredis: '5' },
          devDependencies: { vitest: '2' },
        }),
      }),
      undefined,
    );
    expect(r.kinds).toEqual(['postgres', 'redis']);
    expect(r.from).toEqual({ postgres: 'package.json: pg', redis: 'package.json: ioredis' });
    expect(r.fromSettings).toBe(false);
  });

  it("reads Prisma's provider, docker-compose and .env.example", async () => {
    const r = await resolveServices(
      repo({
        'package.json': JSON.stringify({ dependencies: { '@prisma/client': '5' } }),
        'prisma/schema.prisma':
          'datasource db {\n  provider = "mysql"\n  url = env("DATABASE_URL")\n}\n',
        'docker-compose.yml':
          'services:\n  cache:\n    image: "redis:7"\n  search:\n    image: elasticsearch:8\n',
        '.env.example':
          'DB_READ_URL=mysql://user:pass@localhost:3306/app\nMONGO_URL=\nexport PORT=4000\n',
      }),
      undefined,
    );
    expect(r.kinds).toEqual(['mysql', 'redis', 'mongo']);
    expect(r.from.mysql).toBe('prisma/schema.prisma: mysql');
    expect(r.from.redis).toBe('docker-compose.yml: redis:7');
    expect(r.extraVars).toEqual({ DB_READ_URL: 'mysql' });
  });

  it('needs none for a project without a database, and none for SQLite', async () => {
    expect(
      (
        await resolveServices(
          repo({
            'package.json': JSON.stringify({
              dependencies: { express: '4', '@prisma/client': '5' },
            }),
            'prisma/schema.prisma': 'datasource db {\n  provider = "sqlite"\n}\n',
          }),
          undefined,
        )
      ).kinds,
    ).toEqual([]);
  });

  it("follows the admin's choice over what the files show", async () => {
    const files = { 'package.json': JSON.stringify({ dependencies: { pg: '8', redis: '4' } }) };
    const chosen = await resolveServices(repo(files), { services: ['redis'] });
    expect(chosen).toMatchObject({ kinds: ['redis'], from: {}, fromSettings: true });
    rmSync(dir, { recursive: true, force: true });
    expect((await resolveServices(repo(files), { services: [] })).kinds).toEqual([]);
  });

  it('gives the checks the usual variables, Postgres winning DATABASE_URL', () => {
    const env = serviceEnv(['postgres', 'mysql'], { DB_READ_URL: 'mysql', CACHE: 'redis' });
    expect(env).toContain('DATABASE_URL=postgres://test:test@127.0.0.1:5432/test');
    expect(env).toContain('MYSQL_URL=mysql://test:test@127.0.0.1:3306/test');
    expect(env).toContain('DB_READ_URL=mysql://test:test@127.0.0.1:3306/test');
    // Only names for the services that run.
    expect(env.some((e) => e.startsWith('CACHE='))).toBe(false);
  });

  it('is part of the build, with where each came from', async () => {
    const b = await resolveBuild(
      repo({
        'package.json': JSON.stringify({
          dependencies: { mongoose: '8' },
          scripts: { test: 'jest' },
        }),
      }),
      undefined,
    );
    expect(b.services).toEqual([
      { kind: 'mongo', label: 'MongoDB 7', from: 'package.json: mongoose' },
    ]);
  });

  it('starts them on one shared localhost, in order', async () => {
    const started: ServiceRun[] = [];
    const containers = {
      startService: async (_s: unknown, svc: ServiceRun): Promise<RunningContainer> => {
        started.push(svc);
        return { name: `c-${svc.key}`, logs: async () => '', stop: async () => undefined };
      },
    } as unknown as WorkContainers;
    const session = { id: 's1', orgId: 'o1', image: 'node:20' };
    const none = await startServices(containers, session, { services: [], serviceVars: {} });
    expect(none).toEqual({ network: null, env: [], running: [] });
    const two = await startServices(containers, session, {
      services: [{ kind: 'postgres' }, { kind: 'redis' }],
      serviceVars: {},
    });
    expect(two.network).toBe('c-postgres');
    expect(started.map((x) => [x.key, x.image, x.joinNetworkOf ?? null])).toEqual([
      ['postgres', 'postgres:16-alpine', null],
      ['redis', 'redis:7-alpine', 'c-postgres'],
    ]);
    expect(two.env).toContain('REDIS_URL=redis://127.0.0.1:6379');
  });
});
