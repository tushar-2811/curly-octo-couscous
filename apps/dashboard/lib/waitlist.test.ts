import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

vi.mock('server-only', () => ({}));
vi.spyOn(console, 'log').mockImplementation(() => undefined);
vi.spyOn(console, 'warn').mockImplementation(() => undefined);
vi.spyOn(console, 'error').mockImplementation(() => undefined);

const { joinWaitlist, rateLimiter } = await import('./waitlist');

const person = {
  email: 'Asha@Example.com',
  name: 'Asha Rao',
  company: 'Example Labs',
  team_size: '11-50',
  use_case: 'Frontend tickets',
  source: 'twitter',
};

describe('rateLimiter', () => {
  it('allows 5 a minute per key, then refuses until the window passes', () => {
    const allow = rateLimiter(5, 60_000);
    for (let i = 0; i < 5; i++) expect(allow('1.1.1.1', 1000 + i)).toBe(true);
    expect(allow('1.1.1.1', 2000)).toBe(false);
    expect(allow('2.2.2.2', 2000)).toBe(true);
    expect(allow('1.1.1.1', 61_001)).toBe(true);
  });
});

describe('joinWaitlist without a database', () => {
  it('returns field errors in the API shape', async () => {
    const result = await joinWaitlist(undefined, { email: 'nope', name: '', company: 'X' }, 'r-1');
    expect(result.status).toBe(400);
    expect(result.body).toMatchObject({ code: 'validation_failed', request_id: 'r-1' });
    const paths = 'errors' in result.body ? result.body.errors?.map((e) => e.path) : [];
    expect(paths).toEqual(expect.arrayContaining(['email', 'name']));
  });

  it('answers a bot as usual and stores nothing', async () => {
    const result = await joinWaitlist(undefined, { ...person, website: 'spam.example' }, 'r-2');
    expect(result).toEqual({ status: 202, body: { status: 'requested' } });
  });

  it('says it is unavailable when DATABASE_URL is missing', async () => {
    const result = await joinWaitlist(undefined, person, 'r-3');
    expect(result.status).toBe(503);
    expect(result.body).toMatchObject({ code: 'waitlist_unavailable', request_id: 'r-3' });
  });
});

const url = process.env.TEST_DATABASE_URL;

describe.skipIf(!url)('joinWaitlist on a fresh database (as on Neon)', () => {
  // A throwaway schema stands in for a new, empty Neon database.
  const schema = `waitlist_test_${process.pid}_${Date.now()}`;
  const db = new pg.Pool({ connectionString: url ?? 'postgres://unused', max: 2 });

  beforeAll(async () => {
    await db.query(`drop schema if exists ${schema} cascade`);
  });
  afterAll(async () => {
    await db.query(`drop schema if exists ${schema} cascade`);
    await db.end();
  });

  it('creates the table, saves the request, and updates it on a repeat', async () => {
    const first = await joinWaitlist(db, person, 'r-4', schema);
    expect(first).toEqual({ status: 202, body: { status: 'requested' } });

    const again = await joinWaitlist(
      db,
      { ...person, company: 'Example Labs Pvt Ltd' },
      'r-5',
      schema,
    );
    expect(again.status).toBe(202);

    const { rows } = await db.query(`select * from ${schema}.beta_waitlist`);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      email: 'asha@example.com',
      name: 'Asha Rao',
      company: 'Example Labs Pvt Ltd',
      role: null,
      team_size: '11-50',
      use_case: 'Frontend tickets',
      source: 'twitter',
      status: 'requested',
    });
  });

  it('reports a database failure as unavailable, without throwing', async () => {
    const broken = new pg.Pool({
      connectionString: 'postgres://postgres@127.0.0.1:1/none',
      connectionTimeoutMillis: 500,
    });
    const result = await joinWaitlist(broken, person, 'r-6', schema);
    expect(result.status).toBe(503);
    await broken.end();
  });
});
