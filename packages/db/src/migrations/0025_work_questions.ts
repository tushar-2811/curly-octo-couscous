import { sql, type Kysely } from 'kysely';

/**
 * Ticket work that asks: when the coding agent needs an answer, the session waits with its
 * question; the next answer in the same conversation (or on the ticket) starts a new session
 * that carries on with it, and the waiting one points to it.
 */
export async function up(db: Kysely<unknown>): Promise<void> {
  await sql`
    alter table conversations.code_sessions
      drop constraint code_sessions_status_check,
      add constraint code_sessions_status_check
        check (status in ('queued', 'running', 'waiting', 'resumed', 'done', 'failed')),
      add column question text check (question is null or length(question) <= 2000),
      add column continued_by uuid references conversations.code_sessions (id),
      add column continues uuid references conversations.code_sessions (id)
  `.execute(db);
  await sql`
    create index code_sessions_waiting_idx on conversations.code_sessions (employee_id)
      where status = 'waiting'
  `.execute(db);
}

export async function down(db: Kysely<unknown>): Promise<void> {
  await sql`drop index if exists conversations.code_sessions_waiting_idx`.execute(db);
  await sql`update conversations.code_sessions set status = 'failed' where status in ('waiting', 'resumed')`.execute(
    db,
  );
  await sql`
    alter table conversations.code_sessions
      drop column continues,
      drop column continued_by,
      drop column question,
      drop constraint code_sessions_status_check,
      add constraint code_sessions_status_check
        check (status in ('queued', 'running', 'done', 'failed'))
  `.execute(db);
}
