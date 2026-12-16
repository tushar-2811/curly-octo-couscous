import { sql, type Kysely } from 'kysely';

/**
 * Private beta. `beta_waitlist`: people who asked for access on the website (public form).
 * `beta_access`: who may register a new organization while sign-up is invite-only, by email
 * or by company domain. Both are platform-wide (not per organization), so they have no
 * row-level security; the app role may only read access and add to the waitlist.
 */
export async function up(db: Kysely<unknown>): Promise<void> {
  await sql`
    create table platform.beta_waitlist (
      id uuid primary key default uuidv7(),
      email text not null unique check (length(email) <= 254 and email = lower(email)),
      name text not null check (length(name) between 1 and 120),
      company text not null check (length(company) between 1 and 160),
      role text check (role is null or length(role) <= 120),
      team_size text check (team_size is null or team_size in ('1-10', '11-50', '51-200', '201-1000', '1000+')),
      use_case text check (use_case is null or length(use_case) <= 1000),
      source text check (source is null or length(source) <= 100),
      status text not null default 'requested' check (status in ('requested', 'approved', 'declined')),
      requested_at timestamptz not null default now(),
      decided_at timestamptz,
      updated_at timestamptz not null default now()
    )
  `.execute(db);
  await sql`create index beta_waitlist_status_idx on platform.beta_waitlist (status, requested_at)`.execute(
    db,
  );
  await sql`
    create table platform.beta_access (
      id uuid primary key default uuidv7(),
      kind text not null check (kind in ('email', 'domain')),
      value text not null check (length(value) between 3 and 254 and value = lower(value)),
      note text check (note is null or length(note) <= 500),
      created_at timestamptz not null default now(),
      unique (kind, value)
    )
  `.execute(db);
  await sql`grant select, insert, update on platform.beta_waitlist to aiw_app`.execute(db);
  await sql`grant select on platform.beta_access to aiw_app`.execute(db);
}

export async function down(db: Kysely<unknown>): Promise<void> {
  await sql`drop table if exists platform.beta_access`.execute(db);
  await sql`drop table if exists platform.beta_waitlist`.execute(db);
}
