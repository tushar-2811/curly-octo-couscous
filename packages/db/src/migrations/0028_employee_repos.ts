import { sql, type Kysely } from 'kysely';

/**
 * Each AI employee works in its own repositories. The list used to be the organization's,
 * so picking a backend repository for a backend engineer took the frontend repository away
 * from the frontend engineer. A repository's setup (how it installs and checks, its keys)
 * stays shared: two employees in one repository use the same setup.
 *
 * Existing setups go to the employee that picked them (checked_by).
 */
export async function up(db: Kysely<unknown>): Promise<void> {
  await sql`
    create table workforce.employee_repos (
      org_id uuid not null,
      member_id uuid not null,
      repo text not null check (length(repo) between 1 and 200),
      created_at timestamptz not null default now(),
      primary key (org_id, member_id, repo),
      foreign key (org_id, member_id) references workforce.members (org_id, id) on delete cascade
    )
  `.execute(db);
  await sql`alter table workforce.employee_repos enable row level security`.execute(db);
  await sql`alter table workforce.employee_repos force row level security`.execute(db);
  await sql`
    create policy tenant_isolation on workforce.employee_repos
      using (org_id = app.current_org_id()) with check (org_id = app.current_org_id())
  `.execute(db);
  await sql`grant select, insert, delete on workforce.employee_repos to aiw_app`.execute(db);
  await sql`
    insert into workforce.employee_repos (org_id, member_id, repo)
    select org_id, checked_by, repo from workforce.repo_setups where checked_by is not null
    on conflict do nothing
  `.execute(db);
}

export async function down(db: Kysely<unknown>): Promise<void> {
  await sql`drop table if exists workforce.employee_repos`.execute(db);
}
