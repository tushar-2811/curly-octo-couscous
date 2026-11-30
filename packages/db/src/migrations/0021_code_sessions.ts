import { sql, type Kysely } from 'kysely';

/**
 * Code sessions: each time an AI employee hands a code question to its coding agent
 * (Codex, later Claude Code) in a sandboxed checkout. One per message and repository:
 * what was asked, the answer and the files it used, the model and its usage, how long it
 * took and how it ended. The daily limit counts these; a retried message reuses its answer.
 */
export async function up(db: Kysely<unknown>): Promise<void> {
  await sql`
    create table conversations.code_sessions (
      id uuid primary key default uuidv7(),
      org_id uuid not null,
      employee_id uuid not null,
      message_id uuid not null references conversations.inbound_messages (id),
      kind text not null default 'question' check (kind in ('question', 'change')),
      host text not null check (length(host) <= 40),
      repo text not null check (length(repo) <= 300),
      commit_sha text check (commit_sha is null or length(commit_sha) <= 64),
      agent text not null check (length(agent) <= 40),
      model text check (model is null or length(model) <= 100),
      status text not null default 'running' check (status in ('running', 'done', 'failed')),
      answer text check (answer is null or length(answer) <= 20000),
      files jsonb not null default '[]'::jsonb,
      confident boolean,
      input_tokens int,
      output_tokens int,
      duration_ms int,
      error text check (error is null or length(error) <= 2000),
      created_at timestamptz not null default now(),
      updated_at timestamptz not null default now(),
      unique (message_id, kind, repo),
      foreign key (org_id, employee_id) references workforce.members (org_id, id)
    )
  `.execute(db);
  await sql`
    create index code_sessions_recent_idx on conversations.code_sessions (employee_id, created_at)
  `.execute(db);
  await sql`alter table conversations.code_sessions enable row level security`.execute(db);
  await sql`alter table conversations.code_sessions force row level security`.execute(db);
  await sql`
    create policy tenant_isolation on conversations.code_sessions
      using (org_id = app.current_org_id()) with check (org_id = app.current_org_id())
  `.execute(db);
  await sql`grant select, insert, update on conversations.code_sessions to aiw_app`.execute(db);
}

export async function down(db: Kysely<unknown>): Promise<void> {
  await sql`drop table if exists conversations.code_sessions`.execute(db);
}
