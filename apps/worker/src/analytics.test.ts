import { Writable } from 'node:stream';
import { createDb, createMigrator, withTenant } from '@aiw/db';
import { createLogger } from '@aiw/logger';
import { trackEvent } from '@aiw/platform';
import { hireEmployee, registerOrganization } from '@aiw/workforce';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { clientIdFor, forwardProductEvents, MAX_ATTEMPTS } from './analytics';

const url = process.env.TEST_DATABASE_URL;
const silent = createLogger({
  service: 'test',
  destination: new Writable({ write: (_c, _e, cb) => cb() }),
});

interface Sent {
  url: string;
  body: {
    client_id: string;
    user_id?: string;
    events: { name: string; params: Record<string, unknown> }[];
  };
}

/** A stand-in for GA's collect endpoint that records requests, and can be made to fail. */
function fakeGa() {
  const sent: Sent[] = [];
  let status = 204;
  const fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    sent.push({ url: String(input), body: JSON.parse(String(init?.body)) as Sent['body'] });
    return new Response(null, { status });
  }) as typeof globalThis.fetch;
  return {
    sent,
    fetch,
    fail: (s: number) => (status = s),
  };
}

const ga = {
  measurementId: 'G-TEST12345',
  apiSecret: 'secret-for-tests',
  endpoint: 'https://ga.test/mp/collect',
};

describe.skipIf(!url)('product events', () => {
  const db = createDb({ connectionString: url ?? 'postgres://unused', logger: silent });
  const run = Date.now().toString(36);
  const domain = `events-${run}.test`;
  let orgId: string;
  let adminId: string;
  let novaId: string;

  const ours = (s: Sent[]) =>
    s.flatMap((r) =>
      r.body.events.filter((e) => e.params.org_id === orgId).map((e) => ({ ...e, request: r })),
    );

  beforeAll(async () => {
    const up = await createMigrator(db as never).migrateToLatest();
    if (up.error) throw up.error;
    // Earlier runs' events are not this test's business.
    await db
      .updateTable('platform.product_events')
      .set({ forwarded_at: new Date() })
      .where('forwarded_at', 'is', null)
      .execute();
    const reg = await registerOrganization(db, {
      subject: `test:events-${run}`,
      email: `owner@${domain}`,
      displayName: 'Owner',
      orgName: 'Events Co',
      domain,
      requestId: 'req-setup',
    });
    orgId = reg.organization.id;
    adminId = reg.member.id;
    const ctx = { orgId, actorMemberId: adminId, requestId: 'req-test' };
    const nova = await withTenant(db, orgId, (trx) =>
      hireEmployee(trx, ctx, reg.member, {
        displayName: 'Nova',
        roleKey: 'frontend_engineer',
        title: null,
        orgUnitId: null,
        managerId: null,
        instructions: '',
        email: `nova@${domain}`,
      }),
    );
    novaId = nova.id;
  });
  afterAll(() => db.destroy());

  it('records the funnel steps from audited changes, with ids and no names or emails', async () => {
    const rows = await db
      .selectFrom('platform.product_events')
      .select(['name', 'member_id', 'employee_id', 'properties'])
      .where('org_id', '=', orgId)
      .orderBy('id')
      .execute();
    // Hiring also moves the new employee into onboarding.
    expect(rows.map((r) => r.name)).toEqual([
      'org_created',
      'person_added',
      'employee_hired',
      'employee_state_changed',
    ]);
    expect(rows[2]).toMatchObject({
      member_id: adminId,
      employee_id: novaId,
      properties: { role_key: 'frontend_engineer' },
    });
    expect(JSON.stringify(rows)).not.toContain('@');
    expect(JSON.stringify(rows)).not.toContain('Nova');
  });

  it('records an event once per dedupe key', async () => {
    const event = {
      name: 'pr_merged',
      source: 'worker' as const,
      orgId,
      employeeId: novaId,
      dedupeKey: `pr_closed:${run}`,
      properties: { revisions: 1 },
    };
    await trackEvent(db, event);
    await trackEvent(db, event);
    const n = await db
      .selectFrom('platform.product_events')
      .select((eb) => eb.fn.countAll<string>().as('n'))
      .where('dedupe_key', '=', `pr_closed:${run}`)
      .executeTakeFirstOrThrow();
    expect(Number(n.n)).toBe(1);
  });

  it('sends events to GA grouped per person, then never again', async () => {
    const fake = fakeGa();
    await forwardProductEvents({ db, ga, logger: silent, fetch: fake.fetch });
    const events = ours(fake.sent);
    expect(events.map((e) => e.name).sort()).toEqual([
      'employee_hired',
      'employee_state_changed',
      'org_created',
      'person_added',
      'pr_merged',
    ]);
    const hired = events.find((e) => e.name === 'employee_hired')!;
    expect(hired.request.url).toContain('measurement_id=G-TEST12345');
    expect(hired.request.body.user_id).toBe(adminId);
    expect(hired.request.body.client_id).toBe(clientIdFor(adminId));
    expect(hired.params).toMatchObject({
      role_key: 'frontend_engineer',
      employee_id: novaId,
      event_source: 'web',
      engagement_time_msec: 1,
    });
    // The AI employee's own event has no person: it is keyed to the organization.
    const merged = events.find((e) => e.name === 'pr_merged')!;
    expect(merged.request.body.user_id).toBeUndefined();
    expect(merged.request.body.client_id).toBe(clientIdFor(orgId));

    const again = fakeGa();
    await forwardProductEvents({ db, ga, logger: silent, fetch: again.fetch });
    expect(ours(again.sent)).toEqual([]);
  });

  it('retries when GA fails, up to a limit, and skips events too old for GA', async () => {
    await trackEvent(db, { name: 'tool_checked', source: 'web', orgId, dedupeKey: `retry:${run}` });
    await trackEvent(db, {
      name: 'tool_checked',
      source: 'web',
      orgId,
      dedupeKey: `old:${run}`,
      occurredAt: new Date(Date.now() - 80 * 3600 * 1000),
    });
    const fake = fakeGa();
    fake.fail(500);
    for (let i = 0; i < MAX_ATTEMPTS + 1; i++) {
      await forwardProductEvents({ db, ga, logger: silent, fetch: fake.fetch });
    }
    expect(ours(fake.sent)).toHaveLength(MAX_ATTEMPTS);
    const rows = await db
      .selectFrom('platform.product_events')
      .select(['dedupe_key', 'forwarded_at', 'forward_attempts'])
      .where('dedupe_key', 'in', [`retry:${run}`, `old:${run}`])
      .orderBy('dedupe_key')
      .execute();
    expect(rows).toEqual([
      { dedupe_key: `old:${run}`, forwarded_at: expect.any(Date), forward_attempts: 0 },
      { dedupe_key: `retry:${run}`, forwarded_at: null, forward_attempts: MAX_ATTEMPTS },
    ]);
  });
});
