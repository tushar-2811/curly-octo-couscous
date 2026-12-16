import { sql, type Kysely } from 'kysely';

/**
 * Guardrails for the beta, per organization: an off switch for all its AI work, and a limit
 * on model tokens per calendar month (null: no limit). New and existing organizations get
 * 50 million tokens a month; raise it per organization with `pnpm beta limit`.
 */
export async function up(db: Kysely<unknown>): Promise<void> {
  await sql`
    alter table workforce.organizations
      add column ai_paused_at timestamptz,
      add column ai_paused_reason text check (ai_paused_reason is null or length(ai_paused_reason) <= 500),
      add column monthly_token_limit bigint default 50000000 check (monthly_token_limit is null or monthly_token_limit >= 0)
  `.execute(db);
  await sql`update workforce.organizations set monthly_token_limit = 50000000 where monthly_token_limit is null`.execute(
    db,
  );
}

export async function down(db: Kysely<unknown>): Promise<void> {
  await sql`
    alter table workforce.organizations
      drop column if exists ai_paused_at,
      drop column if exists ai_paused_reason,
      drop column if exists monthly_token_limit
  `.execute(db);
}
