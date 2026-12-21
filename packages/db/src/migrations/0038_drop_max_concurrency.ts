import { sql, type Kysely } from 'kysely';

/**
 * Every AI employee works on one task at a time (claimWorkSlot in engine/code/work.ts), so
 * the per-employee concurrency setting is gone. max_open_tasks still limits open tickets.
 */
export async function up(db: Kysely<unknown>): Promise<void> {
  await sql`alter table workforce.ai_profiles drop column if exists max_concurrency`.execute(db);
}

export async function down(db: Kysely<unknown>): Promise<void> {
  await sql`
    alter table workforce.ai_profiles
      add column if not exists max_concurrency int not null default 2
        check (max_concurrency between 1 and 10)
  `.execute(db);
}
