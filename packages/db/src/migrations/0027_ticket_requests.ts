import { sql, type Kysely } from 'kysely';

/**
 * Work asked for without a ticket. An AI employee works only from a ticket (its branch is named
 * after it), so it asks for one and remembers the request here. The next message in the same
 * conversation that names a ticket starts the work on it, with the original request.
 */
export async function up(db: Kysely<unknown>): Promise<void> {
  await sql`
    create table conversations.ticket_requests (
      id uuid primary key default uuidv7(),
      org_id uuid not null,
      employee_id uuid not null,
      message_id uuid not null unique references conversations.inbound_messages (id),
      conversation_key text not null check (length(conversation_key) <= 500),
      requester text not null check (length(requester) <= 300),
      request text not null check (length(request) <= 8000),
      status text not null default 'waiting' check (status in ('waiting', 'started')),
      issue_key text check (issue_key is null or length(issue_key) <= 100),
      started_by uuid references conversations.inbound_messages (id),
      created_at timestamptz not null default now(),
      updated_at timestamptz not null default now(),
      foreign key (org_id, employee_id) references workforce.members (org_id, id)
    )
  `.execute(db);
  await sql`alter table conversations.ticket_requests enable row level security`.execute(db);
  await sql`alter table conversations.ticket_requests force row level security`.execute(db);
  await sql`
    create policy tenant_isolation on conversations.ticket_requests
      using (org_id = app.current_org_id()) with check (org_id = app.current_org_id())
  `.execute(db);
  await sql`grant select, insert, update on conversations.ticket_requests to aiw_app`.execute(db);
  await sql`
    create index ticket_requests_waiting_idx
      on conversations.ticket_requests (employee_id, conversation_key, created_at desc)
      where status = 'waiting'
  `.execute(db);
}

export async function down(db: Kysely<unknown>): Promise<void> {
  await sql`drop table if exists conversations.ticket_requests`.execute(db);
}
