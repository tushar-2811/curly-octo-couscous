import { sql, type Kysely } from 'kysely';

/**
 * Phase 2: Jira as an intake. Comments on tickets that address an AI employee arrive as
 * messages (source 'jira') and are answered with a Jira comment.
 * - inbound_messages.source allows 'jira'; sender_external_id keeps the sender's account
 *   on the source (their Jira account id), so a reply can @mention them.
 * - conversations.jira_cursors: per organization, how far ticket comments have been read.
 */
export async function up(db: Kysely<unknown>): Promise<void> {
  await sql`
    alter table conversations.inbound_messages
      drop constraint inbound_messages_source_check,
      add constraint inbound_messages_source_check
        check (source in ('google_chat', 'gmail', 'jira', 'simulated')),
      add column sender_external_id text
        check (sender_external_id is null or length(sender_external_id) <= 200)
  `.execute(db);

  await sql`
    create table conversations.jira_cursors (
      org_id uuid primary key references workforce.organizations (id),
      site text not null check (length(site) <= 253),
      last_comment_at timestamptz not null,
      last_polled_at timestamptz,
      last_error text check (last_error is null or length(last_error) <= 2000),
      updated_at timestamptz not null default now()
    )
  `.execute(db);
  await sql`alter table conversations.jira_cursors enable row level security`.execute(db);
  await sql`alter table conversations.jira_cursors force row level security`.execute(db);
  await sql`
    create policy tenant_isolation on conversations.jira_cursors
      using (org_id = app.current_org_id()) with check (org_id = app.current_org_id())
  `.execute(db);
  await sql`grant select, insert, update on conversations.jira_cursors to aiw_app`.execute(db);
}

export async function down(db: Kysely<unknown>): Promise<void> {
  await sql`drop table if exists conversations.jira_cursors`.execute(db);
  await sql`
    alter table conversations.inbound_messages
      drop column if exists sender_external_id,
      drop constraint inbound_messages_source_check,
      add constraint inbound_messages_source_check
        check (source in ('google_chat', 'gmail', 'simulated')) not valid
  `.execute(db);
  // "not valid": Jira messages already stored are kept; only new rows are checked.
}
