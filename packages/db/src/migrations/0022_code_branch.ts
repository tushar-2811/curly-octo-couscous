import { sql, type Kysely } from 'kysely';

/** Code sessions record which branch was read (a ticket's branch, or the default one). */
export async function up(db: Kysely<unknown>): Promise<void> {
  await sql`
    alter table conversations.code_sessions
      add column branch text check (branch is null or length(branch) <= 250)
  `.execute(db);
}

export async function down(db: Kysely<unknown>): Promise<void> {
  await sql`alter table conversations.code_sessions drop column if exists branch`.execute(db);
}
