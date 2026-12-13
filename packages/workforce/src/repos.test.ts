import { Writable } from 'node:stream';
import { createDb, createMigrator, withTenant, type Member } from '@aiw/db';
import { createLogger } from '@aiw/logger';
import type { ActorContext } from '@aiw/platform';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { hireEmployee } from './employees';
import { registerOrganization } from './organizations';
import { listSetups, selectRepos } from './repos';

const url = process.env.TEST_DATABASE_URL;
const silent = createLogger({
  service: 'test',
  destination: new Writable({ write: (_c, _e, cb) => cb() }),
});

describe.skipIf(!url)('repositories per AI employee', () => {
  const db = createDb({ connectionString: url ?? 'postgres://unused', logger: silent });
  const run = Date.now().toString(36);
  const domain = `repos-${run}.test`;
  let admin: Member;
  let ctx: ActorContext;
  const inOrg = <T>(fn: Parameters<typeof withTenant<T>>[2]) => withTenant(db, ctx.orgId, fn);

  beforeAll(async () => {
    const up = await createMigrator(db as never).migrateToLatest();
    if (up.error) throw up.error;
    const reg = await registerOrganization(db, {
      subject: `test:repos-${run}`,
      email: `owner@${domain}`,
      displayName: 'Owner',
      orgName: 'Repos Co',
      domain,
      requestId: 'req-setup',
    });
    admin = reg.member;
    ctx = { orgId: reg.organization.id, actorMemberId: admin.id, requestId: 'req-test' };
    await inOrg(async (trx) => {
      await trx
        .insertInto('workforce.integrations')
        .values({
          org_id: ctx.orgId,
          kind: 'git_host',
          base_url: 'https://github.com',
          settings: JSON.stringify({ host: 'github', owner: 'acme', repos: [] }),
          created_by: admin.id,
          created_at: new Date(),
          updated_at: new Date(),
        })
        .execute();
    });
  });
  afterAll(async () => db.destroy());

  it("picks one employee's repositories without touching another's", async () => {
    await inOrg(async (trx) => {
      const hire = (displayName: string, roleKey: string) =>
        hireEmployee(trx, ctx, admin, {
          displayName,
          roleKey,
          title: null,
          orgUnitId: null,
          managerId: null,
          instructions: '',
        });
      const nova = await hire('Nova', 'frontend_engineer');
      const vinay = await hire('Vinay', 'backend_engineer');
      const repos = async () =>
        (
          await trx
            .selectFrom('workforce.integrations')
            .select('settings')
            .where('kind', '=', 'git_host')
            .executeTakeFirstOrThrow()
        ).settings.repos;

      await selectRepos(trx, ctx, admin, { employeeId: nova.id, repos: [{ name: 'web' }] });
      // Vinay picks the backend only: Nova keeps the frontend.
      const v = await selectRepos(trx, ctx, admin, {
        employeeId: vinay.id,
        repos: [{ name: 'api' }],
      });
      expect(v.setups.map((s) => s.repo)).toEqual(['api']);
      expect(v.removed).toEqual([]);
      expect((await listSetups(trx, nova.id)).map((s) => s.repo)).toEqual(['web']);
      expect((await listSetups(trx)).map((s) => s.repo)).toEqual(['api', 'web']);
      expect(await repos()).toEqual(['api', 'web']);

      // A shared repository keeps its setup while one of them still works in it.
      await selectRepos(trx, ctx, admin, {
        employeeId: vinay.id,
        repos: [{ name: 'api' }, { name: 'web' }],
      });
      const webId = (await listSetups(trx, nova.id))[0]!.id;
      await selectRepos(trx, ctx, admin, { employeeId: vinay.id, repos: [{ name: 'api' }] });
      expect((await listSetups(trx, nova.id))[0]!.id).toBe(webId);

      // Nobody works in it any more: its setup goes.
      await selectRepos(trx, ctx, admin, { employeeId: nova.id, repos: [] });
      expect((await listSetups(trx)).map((s) => s.repo)).toEqual(['api']);
      expect(await repos()).toEqual(['api']);
    });
  });
});
