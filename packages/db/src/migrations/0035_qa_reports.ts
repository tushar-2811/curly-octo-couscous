import { sql, type Kysely } from 'kysely';

/**
 * QA runs: a QA engineer's ticket work tests a pull request end to end instead of changing
 * code. Its session keeps the report: the verdict, what was tested (pull request, branch and
 * commit), each test case with its result, and the bugs found.
 * - code_sessions.qa_report: null for every other kind of work.
 */
export async function up(db: Kysely<unknown>): Promise<void> {
  await sql`alter table conversations.code_sessions add column qa_report jsonb`.execute(db);
}

export async function down(db: Kysely<unknown>): Promise<void> {
  await sql`alter table conversations.code_sessions drop column if exists qa_report`.execute(db);
}
