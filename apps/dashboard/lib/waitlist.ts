import 'server-only';
import type pg from 'pg';
import { z } from 'zod';
import { serverLog } from './server-log';

/**
 * The private beta waitlist for the website-only deployment (LANDING_ONLY). It saves
 * straight to Postgres (Neon on Vercel) in the same table and shape as the API's
 * POST /v1/beta/waitlist (apps/web/src/routes/beta.ts), so the rows can be copied into
 * the main database once the full product is hosted. Keep the two in step.
 */

export const waitlistBody = z.object({
  email: z.email('Enter a valid work email').max(254, 'Use at most 254 characters'),
  name: z.string().trim().min(1, 'Enter your name').max(120, 'Use at most 120 characters'),
  company: z.string().trim().min(1, 'Enter your company').max(160, 'Use at most 160 characters'),
  role: z.string().trim().max(120, 'Use at most 120 characters').optional(),
  team_size: z
    .enum(['1-10', '11-50', '51-200', '201-1000', '1000+'], 'Choose a team size')
    .optional(),
  use_case: z.string().trim().max(1000, 'Use at most 1,000 characters').optional(),
  source: z.string().trim().max(100).optional(),
  /** Left empty by people; filled by bots. */
  website: z.string().max(200).optional(),
});

/** An RFC 7807 problem body, the shape the browser's clientFetch reads. */
export interface Problem {
  status: number;
  code: string;
  title: string;
  detail?: string;
  request_id: string;
  errors?: { path: string; message: string }[];
}

export type WaitlistResult =
  { status: 202; body: { status: string } } | { status: number; body: Problem };

const SCHEMA_NAME = /^[a-z_][a-z0-9_]*$/;

/**
 * Creates the table on a fresh database (Neon). Same columns and checks as migration
 * 0031; ids use gen_random_uuid() because uuidv7() needs Postgres 18. A no-op where the
 * migrations already made it.
 */
export async function ensureTable(db: pg.Pool, schema = 'platform'): Promise<void> {
  if (!SCHEMA_NAME.test(schema)) throw new Error(`invalid schema name: ${schema}`);
  await db.query(`create schema if not exists ${schema}`);
  await db.query(`
    create table if not exists ${schema}.beta_waitlist (
      id uuid primary key default gen_random_uuid(),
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
  `);
}

/**
 * At most `max` requests per IP per window. Kept in memory, so on serverless it holds
 * per running instance only: a brake on one noisy visitor, not a hard limit. The hidden
 * field and the unique email keep bots and repeats out of the list.
 */
export function rateLimiter(max = 5, windowMs = 60_000) {
  const hits = new Map<string, number[]>();
  return (key: string, now = Date.now()): boolean => {
    const recent = (hits.get(key) ?? []).filter((t) => now - t < windowMs);
    if (recent.length >= max) {
      hits.set(key, recent);
      return false;
    }
    recent.push(now);
    hits.set(key, recent);
    if (hits.size > 10_000) {
      for (const [k, times] of hits) if (times.every((t) => now - t >= windowMs)) hits.delete(k);
    }
    return true;
  };
}

/** Validates and saves one waitlist request. Never throws: failures become problems. */
export async function joinWaitlist(
  db: pg.Pool | undefined,
  input: unknown,
  requestId: string,
  schema = 'platform',
): Promise<WaitlistResult> {
  const parsed = waitlistBody.safeParse(input);
  if (!parsed.success) {
    const errors = parsed.error.issues.map((issue) => ({
      path: issue.path.map(String).join('.'),
      message: issue.message,
    }));
    serverLog('warn', 'waitlist validation failed', {
      code: 'validation_failed',
      request_id: requestId,
      errors,
    });
    return {
      status: 400,
      body: {
        status: 400,
        code: 'validation_failed',
        title: 'Request validation failed',
        request_id: requestId,
        errors,
      },
    };
  }
  const body = parsed.data;
  if (body.website) {
    // A bot filled the hidden field: answer as usual, store nothing.
    serverLog('warn', 'waitlist request ignored (bot)', {
      code: 'waitlist_honeypot',
      request_id: requestId,
    });
    return { status: 202, body: { status: 'requested' } };
  }
  if (!db) {
    serverLog('error', 'waitlist has no database: set DATABASE_URL', {
      code: 'waitlist_not_configured',
      request_id: requestId,
    });
    return unavailable(requestId);
  }

  const email = body.email.toLowerCase();
  const values = [
    email,
    body.name,
    body.company,
    body.role || null,
    body.team_size ?? null,
    body.use_case || null,
    body.source || null,
  ];
  try {
    await ready(db, schema);
    const { rows } = await db.query<{ id: string; status: string }>(
      `insert into ${schema}.beta_waitlist (email, name, company, role, team_size, use_case, source)
       values ($1, $2, $3, $4, $5, $6, $7)
       on conflict (email) do update set
         name = excluded.name, company = excluded.company, role = excluded.role,
         team_size = excluded.team_size, use_case = excluded.use_case,
         source = excluded.source, updated_at = now()
       returning id, status`,
      values,
    );
    const row = rows[0];
    if (!row) throw new Error('insert returned no row');
    serverLog('info', 'beta access requested', {
      request_id: requestId,
      waitlist_id: row.id,
      domain: email.split('@')[1],
      team_size: body.team_size ?? null,
      status: row.status,
    });
    return { status: 202, body: { status: row.status } };
  } catch (err) {
    serverLog('error', 'could not save the waitlist request', {
      code: 'waitlist_save_failed',
      request_id: requestId,
      domain: email.split('@')[1],
      err,
    });
    return unavailable(requestId);
  }
}

function unavailable(requestId: string): WaitlistResult {
  return {
    status: 503,
    body: {
      status: 503,
      code: 'waitlist_unavailable',
      title: "Couldn't save your request",
      detail: 'Please try again in a minute.',
      request_id: requestId,
    },
  };
}

/** The table is checked once per running instance (and again after a failure). */
const prepared = new WeakMap<pg.Pool, Map<string, Promise<void>>>();
function ready(db: pg.Pool, schema: string): Promise<void> {
  let bySchema = prepared.get(db);
  if (!bySchema) prepared.set(db, (bySchema = new Map()));
  let p = bySchema.get(schema);
  if (!p) {
    p = ensureTable(db, schema).catch((err: unknown) => {
      bySchema.delete(schema);
      throw err;
    });
    bySchema.set(schema, p);
  }
  return p;
}
