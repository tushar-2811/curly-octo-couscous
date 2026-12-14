import { Writable } from 'node:stream';
import { createDb, createMigrator } from '@aiw/db';
import { createLogger } from '@aiw/logger';
import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildApp } from './app';
import { SESSION_COOKIE, SessionCodec } from './session';

const url = process.env.TEST_DATABASE_URL;

describe.skipIf(!url)('private beta: waitlist and invite-only sign-up', () => {
  const logger = createLogger({
    service: 'web',
    level: 'debug',
    destination: new Writable({ write: (_c, _e, cb) => cb() }),
  });
  const db = createDb({ connectionString: url ?? 'postgres://unused', logger });
  const run = Date.now().toString(36);
  let app: FastifyInstance;

  beforeAll(async () => {
    const up = await createMigrator(db as never).migrateToLatest();
    if (up.error) throw up.error;
    app = await buildApp({
      logger,
      meta: { service: 'web', version: 't', env: 'test' },
      readinessChecks: {},
      auth: {
        db,
        codec: new SessionCodec('s'.repeat(32), 1),
        secureCookies: false,
        devLogin: true,
        beta: { inviteOnly: true },
      },
    });
  });
  afterAll(async () => {
    await db.deleteFrom('platform.beta_waitlist').where('email', 'like', `%${run}%`).execute();
    await db.deleteFrom('platform.beta_access').where('value', 'like', `%${run}%`).execute();
    await app.close();
    await db.destroy();
  });

  async function signIn(email: string) {
    const res = await app.inject({
      method: 'POST',
      url: '/v1/auth/dev-login',
      payload: { email, name: 'Ada' },
    });
    const cookie = res.cookies.find((c) => c.name === SESSION_COOKIE);
    return `${SESSION_COOKIE}=${cookie?.value}`;
  }

  it('adds people to the waitlist, once per email, and checks the fields', async () => {
    const email = `Ada.${run}@Example.com`;
    const payload = { email, name: 'Ada', company: 'Example', team_size: '11-50' };
    const first = await app.inject({ method: 'POST', url: '/v1/beta/waitlist', payload });
    expect(first.statusCode).toBe(202);
    expect(first.json()).toEqual({ status: 'requested' });
    const again = await app.inject({
      method: 'POST',
      url: '/v1/beta/waitlist',
      payload: { ...payload, company: 'Example Inc' },
    });
    expect(again.statusCode).toBe(202);
    const rows = await db
      .selectFrom('platform.beta_waitlist')
      .selectAll()
      .where('email', '=', email.toLowerCase())
      .execute();
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ company: 'Example Inc', team_size: '11-50' });

    const bad = await app.inject({
      method: 'POST',
      url: '/v1/beta/waitlist',
      payload: { email: 'nope', name: '', company: 'X', team_size: '5' },
    });
    expect(bad.statusCode).toBe(400);
    const paths = (bad.json().errors as { path: string }[]).map((e) => e.path);
    expect(paths).toEqual(expect.arrayContaining(['email', 'name', 'team_size']));
  });

  it('stores nothing when the hidden field is filled in', async () => {
    const email = `bot.${run}@example.com`;
    const res = await app.inject({
      method: 'POST',
      url: '/v1/beta/waitlist',
      payload: { email, name: 'Bot', company: 'Bots', website: 'http://spam' },
    });
    expect(res.statusCode).toBe(202);
    const row = await db
      .selectFrom('platform.beta_waitlist')
      .select('id')
      .where('email', '=', email)
      .executeTakeFirst();
    expect(row).toBeUndefined();
  });

  it('lets only invited emails or domains create an organization', async () => {
    const outsider = await signIn(`eve.${run}@outsider-${run}.com`);
    const refused = await app.inject({
      method: 'POST',
      url: '/v1/orgs',
      headers: { cookie: outsider },
      payload: { name: 'Outsider', domain: `outsider-${run}.com` },
    });
    expect(refused.statusCode).toBe(403);
    expect(refused.json()).toMatchObject({ code: 'beta_invite_required' });

    await db
      .insertInto('platform.beta_access')
      .values({ kind: 'domain', value: `partner-${run}.com`, note: null })
      .execute();
    const partner = await signIn(`bob.${run}@partner-${run}.com`);
    const created = await app.inject({
      method: 'POST',
      url: '/v1/orgs',
      headers: { cookie: partner },
      payload: { name: 'Partner', domain: `partner-${run}.com` },
    });
    expect(created.statusCode).toBe(201);
  });
});
