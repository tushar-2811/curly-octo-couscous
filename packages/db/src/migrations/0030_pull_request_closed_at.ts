import { sql, type Kysely } from 'kysely';

/**
 * When a pull request was merged or closed, for the Tasks scorecard (time to merge). Earlier
 * ones get their last update time, the closest record there is.
 */
export async function up(db: Kysely<unknown>): Promise<void> {
  await sql`alter table conversations.pull_requests add column closed_at timestamptz`.execute(db);
  await sql`
    update conversations.pull_requests set closed_at = updated_at where state <> 'open'
  `.execute(db);
}

export async function down(db: Kysely<unknown>): Promise<void> {
  await sql`alter table conversations.pull_requests drop column if exists closed_at`.execute(db);
}
