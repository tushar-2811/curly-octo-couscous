import { sql, type Kysely } from 'kysely';

/**
 * Product analytics: one row per thing that happened in the product (an organization was
 * created, an AI employee hired, a pull request opened). Rows carry internal ids and small
 * facts, never names, emails or work content. The worker forwards them to Google Analytics
 * when it is configured (`forwarded_at`); they are kept here either way, so the funnel can
 * be read with SQL or `pnpm beta events`.
 *
 * Platform-wide like the beta tables, so no row-level security: the app role may add rows
 * and mark them forwarded, nothing else.
 */
export async function up(db: Kysely<unknown>): Promise<void> {
  await sql`
    create table platform.product_events (
      id uuid primary key default uuidv7(),
      name text not null check (name ~ '^[a-z][a-z0-9_]{0,39}$'),
      occurred_at timestamptz not null default now(),
      source text not null check (source in ('web', 'worker')),
      org_id uuid,
      member_id uuid,
      employee_id uuid,
      properties jsonb not null default '{}'::jsonb check (jsonb_typeof(properties) = 'object'),
      dedupe_key text unique check (dedupe_key is null or length(dedupe_key) <= 200),
      forwarded_at timestamptz,
      forward_attempts integer not null default 0
    )
  `.execute(db);
  await sql`
    create index product_events_unforwarded_idx on platform.product_events (id)
      where forwarded_at is null
  `.execute(db);
  await sql`create index product_events_name_idx on platform.product_events (name, occurred_at)`.execute(
    db,
  );
  await sql`create index product_events_org_idx on platform.product_events (org_id, occurred_at)`.execute(
    db,
  );
  await sql`grant select, insert on platform.product_events to aiw_app`.execute(db);
  await sql`grant update (forwarded_at, forward_attempts) on platform.product_events to aiw_app`.execute(
    db,
  );
}

export async function down(db: Kysely<unknown>): Promise<void> {
  await sql`drop table if exists platform.product_events`.execute(db);
}
