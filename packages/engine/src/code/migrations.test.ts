import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { guardOutput, isMigrationPath, migrationRisks, scanMigration, upPart } from './migrations';

describe('the migration guard', () => {
  it('knows a migration file when it sees one', () => {
    expect(isMigrationPath('migrations/0002_orders.sql')).toBe(true);
    expect(isMigrationPath('src/db/migrations/20260101_add_orders.ts')).toBe(true);
    expect(isMigrationPath('prisma/migrations/20260101_init/migration.sql')).toBe(true);
    expect(isMigrationPath('db/migrate/001_users.js')).toBe(true);
    expect(isMigrationPath('sql/0007_backfill.sql')).toBe(true);
    // Not migrations: code, tests, types, snapshots.
    expect(isMigrationPath('src/orders/service.ts')).toBe(false);
    expect(isMigrationPath('src/db/migrations/run.test.ts')).toBe(false);
    expect(isMigrationPath('drizzle/migrations/meta/_journal.json')).toBe(false);
    expect(isMigrationPath('queries/orders.sql')).toBe(false);
  });

  it('finds destructive SQL', () => {
    const scan = (sql: string) => scanMigration('migrations/1_x.sql', sql);
    expect(scan('DROP TABLE orders;')).toEqual(['drops a table']);
    expect(scan('ALTER TABLE orders DROP COLUMN note;')).toEqual(['drops a column']);
    expect(scan('ALTER TABLE `orders` DROP `note`;')).toEqual(['drops a column']);
    expect(scan('DROP SCHEMA billing CASCADE;')).toEqual(['drops a schema or database']);
    expect(scan('TRUNCATE orders;')).toEqual(['empties a table']);
    expect(scan('DELETE FROM orders;')).toEqual(['deletes rows without a WHERE']);
    expect(scan('UPDATE orders SET status = 1;')).toEqual(['updates every row (no WHERE)']);
    expect(scan('ALTER TABLE orders ALTER COLUMN total TYPE integer;')).toEqual([
      "changes a column's type",
    ]);
    expect(scan('ALTER TABLE orders MODIFY total int;')).toEqual(["changes a column's type"]);
    expect(scan('ALTER TABLE orders RENAME COLUMN note TO notes;')).toEqual([
      'renames a table or column',
    ]);
  });

  it('lets additive SQL through', () => {
    const scan = (sql: string) => scanMigration('migrations/1_x.sql', sql);
    expect(
      scan(`CREATE TABLE refunds (id serial primary key, order_id int not null);
ALTER TABLE orders ADD COLUMN note_v2 text;
CREATE INDEX orders_status ON orders (status);
ALTER TABLE orders ALTER COLUMN note DROP NOT NULL;
ALTER TABLE orders DROP CONSTRAINT orders_note_check;
DROP INDEX IF EXISTS orders_old;
UPDATE orders SET status = 2 WHERE status IS NULL;
DELETE FROM sessions WHERE expires_at < now();
-- DROP TABLE orders;
/* TRUNCATE orders; */`),
    ).toEqual([]);
  });

  it('finds destructive steps in Knex, Kysely, Sequelize, TypeORM and Mongo migrations', () => {
    const scan = (code: string) => scanMigration('src/migrations/2_x.ts', code);
    expect(
      scan(`export async function up(knex) {
  await knex.schema.alterTable('orders', (t) => { t.dropColumn('note'); });
}`),
    ).toEqual(['drops a column']);
    expect(
      scan(`export async function up(db) { await db.schema.dropTable('orders').execute(); }`),
    ).toEqual(['drops a table']);
    expect(
      scan(`module.exports = { up: async (q) => { await q.removeColumn('orders', 'note'); } };`),
    ).toEqual(['drops a column']);
    expect(scan(`export async function up(knex) { await knex('orders').del(); }`)).toEqual([
      'deletes rows without a WHERE',
    ]);
    expect(
      scan(
        `export class X { async up(q) { await q.query('ALTER TABLE orders RENAME TO purchases'); } }`,
      ),
    ).toEqual(['renames a table or column']);
    expect(scan(`export async function up(db) { await db.collection('orders').drop(); }`)).toEqual([
      'drops a collection or a field',
    ]);
    expect(
      scan(`export async function up(db) {
  await db.schema.alterTable('orders').alterColumn('total', (c) => c.setDataType('integer')).execute();
}`),
    ).toEqual(["changes a column's type"]);
  });

  it('ignores the down part, which undoes the migration', () => {
    const knex = `export async function up(knex) {
  await knex.schema.createTable('refunds', (t) => { t.increments(); });
}

export async function down(knex) {
  await knex.schema.dropTable('refunds');
}`;
    expect(scanMigration('migrations/3_refunds.ts', knex)).toEqual([]);
    expect(upPart('migrations/3_refunds.ts', knex)).not.toContain('dropTable');
    // Down first, up after.
    expect(
      scanMigration(
        'migrations/3_refunds.js',
        `exports.down = (k) => k.schema.dropTable('refunds');\nexports.up = (k) => k.schema.createTable('refunds', () => {});`,
      ),
    ).toEqual([]);
    // TypeORM classes.
    expect(
      scanMigration(
        'migrations/3_refunds.ts',
        `export class Refunds { public async up(q) { await q.query('CREATE TABLE refunds (id int)'); }
  public async down(q) { await q.query('DROP TABLE refunds'); } }`,
      ),
    ).toEqual([]);
    // SQL with a down section, and down files.
    expect(
      scanMigration(
        'db/migrations/4.sql',
        'CREATE TABLE a (id int);\n-- migrate:down\nDROP TABLE a;',
      ),
    ).toEqual([]);
    expect(scanMigration('migrations/0004_a.down.sql', 'DROP TABLE a;')).toEqual([]);
  });

  it('tells the agent what to do instead', () => {
    const out = guardOutput([{ path: 'migrations/2.sql', findings: ['drops a column'] }]);
    expect(out).toContain('- migrations/2.sql: drops a column');
    expect(out).toContain('make the code stop depending on it');
  });

  describe('in a checkout', () => {
    let dir = '';
    const sh = (...args: string[]) =>
      execFileSync('git', ['-C', dir, ...args], {
        encoding: 'utf8',
        env: { ...process.env, HOME: dir },
      });
    const write = (path: string, text: string) => {
      mkdirSync(join(dir, path, '..'), { recursive: true });
      writeFileSync(join(dir, path), text);
    };
    const start = () => {
      dir = mkdtempSync(join(tmpdir(), 'aiw-migrations-'));
      sh('init', '--quiet');
      sh('config', 'user.email', 'test@test');
      sh('config', 'user.name', 'test');
      write('migrations/0001_init.sql', 'CREATE TABLE orders (id int, note text);\n');
      write('src/app.ts', 'export {};\n');
      sh('add', '--all');
      sh('commit', '--quiet', '-m', 'init');
    };
    afterEach(() => rmSync(dir, { recursive: true, force: true }));

    it('checks new migrations and refuses edits to old ones in new work', async () => {
      start();
      write('migrations/0002_drop.sql', 'ALTER TABLE orders DROP COLUMN note;\n');
      write('migrations/0001_init.sql', 'CREATE TABLE orders (id int);\n');
      write('src/app.ts', 'export const x = 1;\n');
      const r = await migrationRisks(dir, dir, { revision: false });
      expect(r.touched.sort()).toEqual(['migrations/0001_init.sql', 'migrations/0002_drop.sql']);
      expect(r.risks).toEqual([
        {
          path: 'migrations/0001_init.sql',
          findings: ["edits a migration that's already in the repository"],
        },
        { path: 'migrations/0002_drop.sql', findings: ['drops a column'] },
      ]);
      unlinkSync(join(dir, 'migrations/0001_init.sql'));
      const gone = await migrationRisks(dir, dir, { revision: false });
      expect(gone.risks[0]).toEqual({
        path: 'migrations/0001_init.sql',
        findings: ["deletes a migration that's already in the repository"],
      });
    });

    it('lets a revision change its own migration, counting only new risky steps', async () => {
      start();
      // The pull request's own migration is in the last commit.
      write('migrations/0002_note.sql', 'ALTER TABLE orders ADD COLUMN note_v2 text;\n');
      sh('add', '--all');
      sh('commit', '--quiet', '-m', 'PF-1: note');
      write('migrations/0002_note.sql', 'ALTER TABLE orders ADD COLUMN note_v2 varchar(500);\n');
      expect((await migrationRisks(dir, dir, { revision: true })).risks).toEqual([]);
      write(
        'migrations/0002_note.sql',
        'ALTER TABLE orders ADD COLUMN note_v2 text;\nTRUNCATE orders;\n',
      );
      expect((await migrationRisks(dir, dir, { revision: true })).risks).toEqual([
        { path: 'migrations/0002_note.sql', findings: ['empties a table'] },
      ]);
    });

    it('stays out of the way when no migration changed', async () => {
      start();
      write('src/app.ts', 'export const x = 2;\n');
      expect(await migrationRisks(dir, dir, { revision: false })).toEqual({
        touched: [],
        risks: [],
      });
    });
  });
});
