import { sql, type Kysely } from 'kysely';

/**
 * Connectors: nothing in the schema names a particular product any more.
 * - inbound_messages.source is any connector id (google_chat, gmail, jira, slack, …); the
 *   engine's channel registry decides which ones exist.
 * - conversations.people_accounts: a person's account on each service (provider + handle),
 *   learnt from their messages, so a reply can @mention them on any channel. Replaces
 *   conversations.chat_people (Google Chat only); its rows are copied over.
 * - conversations.ticket_actions / ticket_cursors: the Jira-only tables, for any ticket
 *   tracker (provider column).
 */
export async function up(db: Kysely<unknown>): Promise<void> {
  await sql`
    alter table conversations.inbound_messages
      drop constraint inbound_messages_source_check,
      add constraint inbound_messages_source_check check (source ~ '^[a-z][a-z0-9_]{1,40}$')
  `.execute(db);

  await sql`
    create table conversations.people_accounts (
      org_id uuid not null references workforce.organizations (id),
      provider text not null check (provider ~ '^[a-z][a-z0-9_]{1,40}$'),
      handle text not null check (length(handle) between 1 and 200),
      email text check (email is null or length(email) <= 254),
      display_name text check (display_name is null or length(display_name) <= 200),
      updated_at timestamptz not null default now(),
      primary key (org_id, provider, handle)
    )
  `.execute(db);
  await sql`create index people_accounts_email_idx on conversations.people_accounts (org_id, email)`.execute(
    db,
  );
  await sql`alter table conversations.people_accounts enable row level security`.execute(db);
  await sql`alter table conversations.people_accounts force row level security`.execute(db);
  await sql`
    create policy tenant_isolation on conversations.people_accounts
      using (org_id = app.current_org_id()) with check (org_id = app.current_org_id())
  `.execute(db);
  await sql`grant select, insert, update on conversations.people_accounts to aiw_app`.execute(db);
  await sql`
    insert into conversations.people_accounts (org_id, provider, handle, email, display_name, updated_at)
    select org_id, 'google_chat', chat_user, email, display_name, updated_at
    from conversations.chat_people
    on conflict do nothing
  `.execute(db);
  await sql`drop table conversations.chat_people`.execute(db);

  await sql`alter table conversations.jira_actions rename to ticket_actions`.execute(db);
  await sql`
    alter table conversations.ticket_actions
      add column provider text not null default 'jira'
  `.execute(db);
  await sql`alter index conversations.jira_actions_recent_idx rename to ticket_actions_recent_idx`.execute(
    db,
  );

  await sql`alter table conversations.jira_cursors rename to ticket_cursors`.execute(db);
  await sql`
    alter table conversations.ticket_cursors
      add column provider text not null default 'jira',
      drop constraint jira_cursors_pkey,
      add primary key (org_id, provider)
  `.execute(db);
}

export async function down(db: Kysely<unknown>): Promise<void> {
  await sql`
    alter table conversations.ticket_cursors
      drop constraint ticket_cursors_pkey,
      add constraint jira_cursors_pkey primary key (org_id),
      drop column provider
  `.execute(db);
  await sql`alter table conversations.ticket_cursors rename to jira_cursors`.execute(db);
  await sql`alter index conversations.ticket_actions_recent_idx rename to jira_actions_recent_idx`.execute(
    db,
  );
  await sql`alter table conversations.ticket_actions drop column provider`.execute(db);
  await sql`alter table conversations.ticket_actions rename to jira_actions`.execute(db);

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
    insert into conversations.chat_people (org_id, email, chat_user, display_name, updated_at)
    select distinct on (org_id, email) org_id, email, handle, display_name, updated_at
    from conversations.people_accounts
    where provider = 'google_chat' and email is not null
    order by org_id, email, updated_at desc
  `.execute(db);
  await sql`drop table conversations.people_accounts`.execute(db);

  await sql`
    alter table conversations.inbound_messages
      drop constraint inbound_messages_source_check,
      add constraint inbound_messages_source_check
        check (source in ('google_chat', 'gmail', 'jira', 'simulated')) not valid
  `.execute(db);
}
