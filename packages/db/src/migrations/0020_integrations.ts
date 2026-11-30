import { sql, type Kysely } from 'kysely';

/**
 * Integrations per organization, connected per AI employee during onboarding.
 * - workforce.integrations: a tool the organization uses (kind "jira"): where it is
 *   (base_url) and its settings (allowed projects). One per kind per organization.
 * - workforce.employee_tools: an AI employee's own account on that tool, connected in
 *   onboarding: who it is there, its encrypted credential (platform.secrets), what it may
 *   do (change tickets, answer comments), and whether the account still works.
 * - app.ticket_comment_readers: cross-tenant lookup for the worker (ids only): which
 *   employees read and answer ticket comments.
 * Replaces the deployment-wide JIRA_* settings.
 */
export async function up(db: Kysely<unknown>): Promise<void> {
  await sql`
    create table workforce.integrations (
      id uuid primary key default uuidv7(),
      org_id uuid not null references workforce.organizations (id),
      kind text not null check (kind ~ '^[a-z][a-z0-9_]{1,40}$'),
      base_url text not null check (length(base_url) <= 500),
      settings jsonb not null default '{}'::jsonb,
      created_by uuid,
      created_at timestamptz not null default now(),
      updated_at timestamptz not null default now(),
      unique (org_id, kind),
      unique (org_id, id)
    )
  `.execute(db);
  await sql`
    create table workforce.employee_tools (
      id uuid primary key default uuidv7(),
      org_id uuid not null,
      member_id uuid not null,
      integration_id uuid not null,
      kind text not null,
      account_id text check (account_id is null or length(account_id) <= 200),
      account_name text check (account_name is null or length(account_name) <= 200),
      account_email text check (account_email is null or length(account_email) <= 254),
      credential_ref uuid,
      status text not null default 'connected'
        check (status in ('connected', 'failed', 'disconnected')),
      can_act boolean not null default true,
      answer_comments boolean not null default false,
      last_verified_at timestamptz,
      last_error text check (last_error is null or length(last_error) <= 2000),
      created_by uuid,
      created_at timestamptz not null default now(),
      updated_at timestamptz not null default now(),
      foreign key (org_id, member_id) references workforce.members (org_id, id),
      foreign key (org_id, integration_id) references workforce.integrations (org_id, id)
    )
  `.execute(db);
  await sql`
    create unique index employee_tools_one_live
      on workforce.employee_tools (member_id, integration_id) where status <> 'disconnected'
  `.execute(db);
  for (const table of ['workforce.integrations', 'workforce.employee_tools']) {
    await sql`alter table ${sql.raw(table)} enable row level security`.execute(db);
    await sql`alter table ${sql.raw(table)} force row level security`.execute(db);
    await sql`
      create policy tenant_isolation on ${sql.raw(table)}
        using (org_id = app.current_org_id()) with check (org_id = app.current_org_id())
    `.execute(db);
    await sql`grant select, insert, update on ${sql.raw(table)} to aiw_app`.execute(db);
  }

  await sql`
    create function app.ticket_comment_readers()
    returns table (org_id uuid, integration_id uuid, member_id uuid)
    language sql stable security definer set search_path = pg_catalog, workforce
    as $$
      select t.org_id, t.integration_id, t.member_id
      from workforce.employee_tools t
      join workforce.members m on m.id = t.member_id and m.type = 'ai'
      where t.status = 'connected'
        and t.answer_comments
        and m.status not in ('suspended', 'terminated')
      order by t.org_id, t.integration_id, t.created_at
    $$
  `.execute(db);
  await sql`revoke all on function app.ticket_comment_readers() from public`.execute(db);
  await sql`grant execute on function app.ticket_comment_readers() to aiw_app`.execute(db);
}

export async function down(db: Kysely<unknown>): Promise<void> {
  await sql`drop function if exists app.ticket_comment_readers()`.execute(db);
  await sql`drop table if exists workforce.employee_tools`.execute(db);
  await sql`drop table if exists workforce.integrations`.execute(db);
}
