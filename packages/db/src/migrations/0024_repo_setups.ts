import { sql, type Kysely } from 'kysely';

/**
 * Repository setup: each repository AI employees may work on gets a setup check. It works out
 * the kind of project (and whether it is in the employee's specialty), how to install and
 * check it, what it still needs (keys, registry access), and tries the install and checks in
 * a container. Ticket work only starts in a repository whose setup is ready.
 *
 * Keys a project needs (environment values, secret files like .npmrc) are stored encrypted in
 * platform.secrets; a setup keeps only their names, where they are used, and references.
 * The per-repository build settings that lived in the code host tool's settings move here.
 */
export async function up(db: Kysely<unknown>): Promise<void> {
  await sql`
    create table workforce.repo_setups (
      id uuid primary key default uuidv7(),
      org_id uuid not null,
      integration_id uuid not null references workforce.integrations (id) on delete cascade,
      repo text not null check (length(repo) between 1 and 200),
      branch text check (branch is null or length(branch) <= 250),
      checked_by uuid,
      status text not null default 'queued'
        check (status in ('queued', 'checking', 'ready', 'needs_setup', 'unsupported', 'failed')),
      stack_key text check (stack_key is null or length(stack_key) <= 40),
      stack_label text check (stack_label is null or length(stack_label) <= 100),
      overrides jsonb not null default '{}'::jsonb,
      build jsonb,
      findings jsonb not null default '[]'::jsonb,
      results jsonb not null default '[]'::jsonb,
      secrets jsonb not null default '[]'::jsonb,
      duration_ms int,
      error text check (error is null or length(error) <= 2000),
      checked_at timestamptz,
      created_at timestamptz not null default now(),
      updated_at timestamptz not null default now(),
      unique (org_id, repo),
      foreign key (org_id, checked_by) references workforce.members (org_id, id)
    )
  `.execute(db);
  await sql`alter table workforce.repo_setups enable row level security`.execute(db);
  await sql`alter table workforce.repo_setups force row level security`.execute(db);
  await sql`
    create policy tenant_isolation on workforce.repo_setups
      using (org_id = app.current_org_id()) with check (org_id = app.current_org_id())
  `.execute(db);
  await sql`grant select, insert, update, delete on workforce.repo_setups to aiw_app`.execute(db);

  // Build settings saved on the code host tool become setups (to be checked again).
  await sql`
    insert into workforce.repo_setups (org_id, integration_id, repo, overrides, secrets)
    select
      i.org_id,
      i.id,
      b.key,
      jsonb_strip_nulls(jsonb_build_object(
        'image', b.value -> 'image', 'install', b.value -> 'install', 'checks', b.value -> 'checks'
      )),
      case when b.value ? 'npmrc_ref' then jsonb_build_array(jsonb_build_object(
        'name', '.npmrc', 'kind', 'file', 'use', 'install',
        'ref', b.value ->> 'npmrc_ref', 'updated_at', now()
      )) else '[]'::jsonb end
    from workforce.integrations i, jsonb_each(i.settings -> 'builds') b
    where i.kind = 'git_host' and jsonb_typeof(i.settings -> 'builds') = 'object'
    on conflict do nothing
  `.execute(db);
  await sql`
    update workforce.integrations set settings = settings - 'builds' where settings ? 'builds'
  `.execute(db);
}

export async function down(db: Kysely<unknown>): Promise<void> {
  await sql`drop table if exists workforce.repo_setups`.execute(db);
}
