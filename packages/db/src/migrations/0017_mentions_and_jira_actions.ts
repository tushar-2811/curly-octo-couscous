import { sql, type Kysely } from 'kysely';

/**
 * Phase 2: @mentions and Jira actions.
 * - conversations.chat_people: each person's Chat user id (users/123), learnt from the
 *   messages they send, so a reply can @mention them.
 * - outbound_messages.mentions: who a reply mentions ([{name, email, chat_user}]); the body
 *   keeps readable "@Name" and Chat delivery turns them into real mentions.
 * - conversations.jira_actions: every Jira change an employee makes (comment, status move,
 *   assignment), once per message and step, with its outcome. Also the rate limit's count.
 */
export async function up(db: Kysely<unknown>): Promise<void> {
  await sql`
    create table conversations.chat_people (
      org_id uuid not null references workforce.organizations (id),
      email text not null check (length(email) <= 254),
      chat_user text not null check (length(chat_user) <= 200),
      display_name text check (display_name is null or length(display_name) <= 200),
      updated_at timestamptz not null default now(),
      primary key (org_id, email)
    )
  `.execute(db);
  await sql`alter table conversations.chat_people enable row level security`.execute(db);
  await sql`alter table conversations.chat_people force row level security`.execute(db);
  await sql`
    create policy tenant_isolation on conversations.chat_people
      using (org_id = app.current_org_id()) with check (org_id = app.current_org_id())
  `.execute(db);
  await sql`grant select, insert, update on conversations.chat_people to aiw_app`.execute(db);

  await sql`
    alter table conversations.outbound_messages
      add column mentions jsonb not null default '[]'::jsonb
  `.execute(db);

  await sql`
    create table conversations.jira_actions (
      id uuid primary key default uuidv7(),
      org_id uuid not null,
      employee_id uuid not null,
      message_id uuid not null references conversations.inbound_messages (id),
      seq int not null check (seq between 0 and 20),
      issue_key text not null check (length(issue_key) <= 40),
      kind text not null check (kind in ('comment', 'transition', 'assign')),
      request jsonb not null,
      status text not null default 'planned'
        check (status in ('planned', 'done', 'skipped', 'failed')),
      result jsonb,
      error text check (error is null or length(error) <= 2000),
      created_at timestamptz not null default now(),
      updated_at timestamptz not null default now(),
      unique (message_id, seq),
      foreign key (org_id, employee_id) references workforce.members (org_id, id)
    )
  `.execute(db);
  await sql`
    create index jira_actions_recent_idx on conversations.jira_actions (employee_id, created_at)
  `.execute(db);
  await sql`alter table conversations.jira_actions enable row level security`.execute(db);
  await sql`alter table conversations.jira_actions force row level security`.execute(db);
  await sql`
    create policy tenant_isolation on conversations.jira_actions
      using (org_id = app.current_org_id()) with check (org_id = app.current_org_id())
  `.execute(db);
  await sql`grant select, insert, update on conversations.jira_actions to aiw_app`.execute(db);
}

export async function down(db: Kysely<unknown>): Promise<void> {
  await sql`drop table if exists conversations.jira_actions`.execute(db);
  await sql`alter table conversations.outbound_messages drop column if exists mentions`.execute(db);
  await sql`drop table if exists conversations.chat_people`.execute(db);
}
