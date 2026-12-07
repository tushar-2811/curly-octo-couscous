import { sql, type Kysely } from 'kysely';

/**
 * Ticket work: an AI employee writes the code for a ticket and opens a pull request.
 * - code_sessions (kind 'change') gain a queue state and what the work produced: the ticket,
 *   the branch it started from and its own branch, the checks it ran, the pull request.
 * - ticket_actions gain the 'work' kind (the plan said: do this ticket).
 * - outbound_messages gain the 'update' kind: a later message in the same conversation
 *   ("the pull request is ready"), sent when the work ends.
 */
export async function up(db: Kysely<unknown>): Promise<void> {
  // Check constraints keep their first names when tables are renamed: find them by what they check.
  await sql`
    do $$
    declare c record;
    begin
      for c in
        select conrelid::regclass as tbl, conname
        from pg_constraint
        where contype = 'c'
          and conrelid in (
            'conversations.code_sessions'::regclass,
            'conversations.ticket_actions'::regclass,
            'conversations.outbound_messages'::regclass
          )
          and (
            pg_get_constraintdef(oid) like '%(kind = ANY%'
            or (conrelid = 'conversations.code_sessions'::regclass
                and pg_get_constraintdef(oid) like '%(status = ANY%')
          )
      loop
        execute format('alter table %s drop constraint %I', c.tbl, c.conname);
      end loop;
    end $$
  `.execute(db);
  await sql`
    alter table conversations.code_sessions
      add constraint code_sessions_kind_check check (kind in ('question', 'change')),
      add constraint code_sessions_status_check
        check (status in ('queued', 'running', 'done', 'failed')),
      add column issue_key text check (issue_key is null or length(issue_key) <= 40),
      add column base_branch text check (base_branch is null or length(base_branch) <= 250),
      add column work_branch text check (work_branch is null or length(work_branch) <= 250),
      add column request text check (request is null or length(request) <= 8000),
      add column checks jsonb not null default '[]'::jsonb,
      add column rounds int not null default 0,
      add column pr_url text check (pr_url is null or length(pr_url) <= 500),
      add column started_at timestamptz,
      add column finished_at timestamptz
  `.execute(db);
  await sql`
    create index code_sessions_queue_idx on conversations.code_sessions (status, created_at)
      where kind = 'change'
  `.execute(db);
  await sql`
    alter table conversations.ticket_actions
      add constraint ticket_actions_kind_check
        check (kind in ('comment', 'transition', 'assign', 'work'))
  `.execute(db);
  await sql`
    alter table conversations.outbound_messages
      add constraint outbound_messages_kind_check check (kind in ('reply', 'ack', 'update'))
  `.execute(db);
}

export async function down(db: Kysely<unknown>): Promise<void> {
  await sql`delete from conversations.outbound_messages where kind = 'update'`.execute(db);
  await sql`
    alter table conversations.outbound_messages
      drop constraint outbound_messages_kind_check,
      add constraint outbound_messages_kind_check check (kind in ('reply', 'ack')) not valid
  `.execute(db);
  await sql`
    alter table conversations.ticket_actions
      drop constraint ticket_actions_kind_check,
      add constraint ticket_actions_kind_check
        check (kind in ('comment', 'transition', 'assign')) not valid
  `.execute(db);
  await sql`drop index if exists conversations.code_sessions_queue_idx`.execute(db);
  await sql`
    alter table conversations.code_sessions
      drop column issue_key,
      drop column base_branch,
      drop column work_branch,
      drop column request,
      drop column checks,
      drop column rounds,
      drop column pr_url,
      drop column started_at,
      drop column finished_at,
      drop constraint code_sessions_status_check,
      add constraint code_sessions_status_check
        check (status in ('running', 'done', 'failed')) not valid
  `.execute(db);
}
