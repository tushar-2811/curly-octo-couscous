import { sql, type Kysely } from 'kysely';

/**
 * Evidence in the employee's own Google Drive: each piece of ticket work (screenshots, the
 * backend report, a QA run's report, results and tests) is kept in a folder there, linked on
 * the ticket. The session keeps the folder's link for the dashboard.
 * - code_sessions.evidence_url: null when nothing was kept (no Drive access, or no evidence).
 */
export async function up(db: Kysely<unknown>): Promise<void> {
  await sql`alter table conversations.code_sessions add column evidence_url text`.execute(db);
}

export async function down(db: Kysely<unknown>): Promise<void> {
  await sql`alter table conversations.code_sessions drop column if exists evidence_url`.execute(db);
}
