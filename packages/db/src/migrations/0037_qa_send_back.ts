import { sql, type Kysely } from 'kysely';

/**
 * QA sends failed work back.
 * - code_sessions.qa_for: on a developer's fix run (a revision of its pull request), the QA
 *   session whose report it fixes, so a retest follows it when it pushes. Null otherwise.
 * - The one-session-per-message index also leaves out sessions that continue another (a QA
 *   retest runs for the same message as the QA run before it).
 */
export async function up(db: Kysely<unknown>): Promise<void> {
  await sql`alter table conversations.code_sessions add column qa_for uuid`.execute(db);
  await sql`drop index conversations.code_sessions_message_kind_repo_key`.execute(db);
  await sql`
    create unique index code_sessions_message_kind_repo_key
      on conversations.code_sessions (message_id, kind, repo)
      where pull_request_id is null and continues is null
  `.execute(db);
}

export async function down(db: Kysely<unknown>): Promise<void> {
  await sql`drop index conversations.code_sessions_message_kind_repo_key`.execute(db);
  // Retests share their message with the QA run before them: only the first one stays.
  await sql`
    create temporary table retests on commit drop as
      select s.id from conversations.code_sessions s
      where s.continues is not null and s.pull_request_id is null
        and exists (
          select 1 from conversations.code_sessions o
          where o.message_id = s.message_id and o.kind = s.kind and o.repo = s.repo
            and o.pull_request_id is null and o.continues is null and o.id <> s.id
        )
  `.execute(db);
  await sql`
    update conversations.code_sessions set continues = null
    where continues in (select id from retests)
  `.execute(db);
  await sql`delete from conversations.code_sessions where id in (select id from retests)`.execute(
    db,
  );
  await sql`
    create unique index code_sessions_message_kind_repo_key
      on conversations.code_sessions (message_id, kind, repo) where pull_request_id is null
  `.execute(db);
  await sql`alter table conversations.code_sessions drop column if exists qa_for`.execute(db);
}
