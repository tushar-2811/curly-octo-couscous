import { sql, type Kysely } from 'kysely';

/**
 * Asking a colleague. When an AI employee can't answer something and a colleague (a person or
 * another AI employee) is the one who would know, it asks them in a direct chat, tells the
 * person waiting that it is checking, and passes the answer on when it comes.
 * - colleague_questions: each question asked, the message that led to it (where the answer
 *   goes back), the direct chat it was asked in, and how it ended.
 * - outbound_messages gain the 'ask' kind: the question itself, sent to the colleague.
 */
export async function up(db: Kysely<unknown>): Promise<void> {
  await sql`
    alter table conversations.outbound_messages
      drop constraint outbound_messages_kind_check,
      add constraint outbound_messages_kind_check
        check (kind in ('reply', 'ack', 'update', 'ask'))
  `.execute(db);
  await sql`
    create table conversations.colleague_questions (
      id uuid primary key default uuidv7(),
      org_id uuid not null,
      employee_id uuid not null,
      colleague_id uuid not null,
      message_id uuid not null references conversations.inbound_messages (id),
      outbound_id uuid not null unique references conversations.outbound_messages (id),
      question text not null check (length(question) between 1 and 2000),
      status text not null default 'open'
        check (status in ('open', 'answered', 'expired', 'failed')),
      space_name text check (space_name is null or length(space_name) <= 200),
      asked_at timestamptz,
      answer_message_id uuid references conversations.inbound_messages (id),
      answer text check (answer is null or length(answer) <= 8000),
      error text check (error is null or length(error) <= 500),
      created_at timestamptz not null default now(),
      updated_at timestamptz not null default now(),
      foreign key (org_id, employee_id) references workforce.members (org_id, id),
      foreign key (org_id, colleague_id) references workforce.members (org_id, id),
      check (employee_id <> colleague_id)
    )
  `.execute(db);
  await sql`alter table conversations.colleague_questions enable row level security`.execute(db);
  await sql`alter table conversations.colleague_questions force row level security`.execute(db);
  await sql`
    create policy tenant_isolation on conversations.colleague_questions
      using (org_id = app.current_org_id()) with check (org_id = app.current_org_id())
  `.execute(db);
  await sql`grant select, insert, update on conversations.colleague_questions to aiw_app`.execute(
    db,
  );
  await sql`
    create index colleague_questions_open_idx
      on conversations.colleague_questions (employee_id, colleague_id, created_at desc)
      where status = 'open'
  `.execute(db);
  // The worker's follow-up: questions asked longer ago than p_minutes and still unanswered,
  // in every organization (it then works on each inside that organization only).
  await sql`
    create function app.overdue_colleague_questions(p_minutes integer, p_max integer)
    returns table (org_id uuid, question_id uuid)
    language sql stable security definer set search_path = pg_catalog, conversations
    as $$
      select q.org_id, q.id
      from conversations.colleague_questions q
      where q.status = 'open'
        and coalesce(q.asked_at, q.created_at) < now() - make_interval(mins => greatest(p_minutes, 1))
      order by q.created_at
      limit least(greatest(p_max, 1), 200)
    $$
  `.execute(db);
  await sql`revoke all on function app.overdue_colleague_questions(integer, integer) from public`.execute(
    db,
  );
  await sql`grant execute on function app.overdue_colleague_questions(integer, integer) to aiw_app`.execute(
    db,
  );
  await sql`
    create index colleague_questions_asked_idx
      on conversations.colleague_questions (employee_id, colleague_id, created_at desc)
  `.execute(db);
}

export async function down(db: Kysely<unknown>): Promise<void> {
  await sql`drop function if exists app.overdue_colleague_questions(integer, integer)`.execute(db);
  await sql`drop table if exists conversations.colleague_questions`.execute(db);
  await sql`delete from conversations.outbound_messages where kind = 'ask'`.execute(db);
  await sql`
    alter table conversations.outbound_messages
      drop constraint outbound_messages_kind_check,
      add constraint outbound_messages_kind_check
        check (kind in ('reply', 'ack', 'update')) not valid
  `.execute(db);
}
