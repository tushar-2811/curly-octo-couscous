import { sql, type Kysely } from 'kysely';

/**
 * Pull requests an AI employee opened, watched for review comments. While one is open the
 * worker reads its new comments; once reviewers go quiet, a revision session (a code session
 * that points to the pull request) changes the code on the same branch, pushes, and replies
 * there. Merged or closed pull requests are no longer watched.
 */
export async function up(db: Kysely<unknown>): Promise<void> {
  await sql`
    create table conversations.pull_requests (
      id uuid primary key default uuidv7(),
      org_id uuid not null,
      employee_id uuid not null,
      session_id uuid not null references conversations.code_sessions (id),
      message_id uuid not null references conversations.inbound_messages (id),
      host text not null check (length(host) between 1 and 40),
      repo text not null check (length(repo) between 1 and 200),
      number text not null check (length(number) between 1 and 40),
      url text not null check (length(url) <= 1000),
      issue_key text check (issue_key is null or length(issue_key) <= 100),
      branch text not null check (length(branch) <= 250),
      base_branch text not null check (length(base_branch) <= 250),
      state text not null default 'open' check (state in ('open', 'merged', 'closed')),
      seen_until timestamptz not null default now(),
      seen_ids jsonb not null default '[]'::jsonb,
      revisions int not null default 0,
      checked_at timestamptz,
      error text check (error is null or length(error) <= 2000),
      created_at timestamptz not null default now(),
      updated_at timestamptz not null default now(),
      unique (org_id, host, repo, number),
      foreign key (org_id, employee_id) references workforce.members (org_id, id)
    )
  `.execute(db);
  await sql`alter table conversations.pull_requests enable row level security`.execute(db);
  await sql`alter table conversations.pull_requests force row level security`.execute(db);
  await sql`
    create policy tenant_isolation on conversations.pull_requests
      using (org_id = app.current_org_id()) with check (org_id = app.current_org_id())
  `.execute(db);
  await sql`grant select, insert, update on conversations.pull_requests to aiw_app`.execute(db);
  await sql`
    create index pull_requests_open_idx on conversations.pull_requests (checked_at nulls first)
      where state = 'open'
  `.execute(db);

  await sql`
    alter table conversations.code_sessions
      add column pull_request_id uuid references conversations.pull_requests (id)
  `.execute(db);
  // Revisions share the message that asked for the work: one session per message, repository
  // and kind holds for everything else.
  await sql`
    alter table conversations.code_sessions drop constraint code_sessions_message_id_kind_repo_key
  `.execute(db);
  await sql`
    create unique index code_sessions_message_kind_repo_key
      on conversations.code_sessions (message_id, kind, repo) where pull_request_id is null
  `.execute(db);
  await sql`
    create index code_sessions_pull_request_idx on conversations.code_sessions (pull_request_id)
      where pull_request_id is not null
  `.execute(db);

  await sql.raw(BACKFILL).execute(db);

  // The watcher runs across organizations: it lists open pull requests, least recently checked
  // first, and reads each one in its own organization.
  await sql`
    create function app.open_pull_requests(p_max integer)
    returns table (org_id uuid, id uuid)
    language sql stable security definer set search_path = pg_catalog, conversations
    as $$
      select p.org_id, p.id
      from conversations.pull_requests p
      where p.state = 'open'
      order by p.checked_at nulls first
      limit least(greatest(p_max, 1), 500)
    $$
  `.execute(db);
  await sql`revoke all on function app.open_pull_requests(integer) from public`.execute(db);
  await sql`grant execute on function app.open_pull_requests(integer) to aiw_app`.execute(db);
}

/**
 * Pull requests opened before this: watched from now on (comments made before it are not
 * read). The newest session per pull request, whose number is the end of its link.
 */
export const BACKFILL = `
  insert into conversations.pull_requests
    (org_id, employee_id, session_id, message_id, host, repo, number, url, issue_key, branch,
     base_branch)
  select distinct on (s.org_id, s.host, s.repo, substring(s.pr_url from '([0-9]+)/?$'))
    s.org_id, s.employee_id, s.id, s.message_id, s.host, s.repo,
    substring(s.pr_url from '([0-9]+)/?$'), s.pr_url, s.issue_key, s.work_branch, s.base_branch
  from conversations.code_sessions s
  where s.kind = 'change' and s.status = 'done' and s.pr_url ~ '[0-9]+/?$'
    and s.work_branch is not null and s.base_branch is not null
  order by s.org_id, s.host, s.repo, substring(s.pr_url from '([0-9]+)/?$'), s.created_at desc
  on conflict do nothing
`;

export async function down(db: Kysely<unknown>): Promise<void> {
  await sql`drop function if exists app.open_pull_requests(integer)`.execute(db);
  await sql`drop index if exists conversations.code_sessions_pull_request_idx`.execute(db);
  await sql`drop index if exists conversations.code_sessions_message_kind_repo_key`.execute(db);
  await sql`
    update conversations.code_sessions set continued_by = null
    where continued_by in (select id from conversations.code_sessions where pull_request_id is not null)
  `.execute(db);
  await sql`delete from conversations.code_sessions where pull_request_id is not null`.execute(db);
  await sql`alter table conversations.code_sessions drop column if exists pull_request_id`.execute(
    db,
  );
  await sql`drop table if exists conversations.pull_requests`.execute(db);
  await sql`
    alter table conversations.code_sessions
      add constraint code_sessions_message_id_kind_repo_key unique (message_id, kind, repo)
  `.execute(db);
}
