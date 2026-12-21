import pg from 'pg';
import { serverLog } from '@/lib/server-log';
import { LANDING_ONLY } from '@/lib/site';
import { joinWaitlist, rateLimiter, type Problem } from '@/lib/waitlist';

/**
 * POST /api/waitlist: the beta waitlist on the website-only deployment, saved straight to
 * Postgres (DATABASE_URL, Neon on Vercel). Where the full product runs, the form uses the
 * API's /v1/beta/waitlist instead and this route answers 404.
 */
export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

let pool: pg.Pool | undefined;
function database(): pg.Pool | undefined {
  const url = process.env.DATABASE_URL?.trim();
  if (!url) return undefined;
  if (!pool) {
    pool = new pg.Pool({
      connectionString: url,
      // Serverless: few connections per instance; Neon's pooled URL handles the rest.
      max: 3,
      idleTimeoutMillis: 10_000,
      connectionTimeoutMillis: 5_000,
    });
    pool.on('error', (err) => serverLog('warn', 'waitlist database connection dropped', { err }));
  }
  return pool;
}

const allow = rateLimiter(5, 60_000);

function clientIp(request: Request): string {
  const forwarded = request.headers.get('x-forwarded-for')?.split(',')[0]?.trim();
  return forwarded || request.headers.get('x-real-ip') || 'unknown';
}

function problem(body: Problem): Response {
  return Response.json(body, {
    status: body.status,
    headers: { 'content-type': 'application/problem+json', 'x-request-id': body.request_id },
  });
}

export async function POST(request: Request): Promise<Response> {
  const requestId = request.headers.get('x-request-id')?.slice(0, 64) || crypto.randomUUID();
  if (!LANDING_ONLY) {
    return problem({
      status: 404,
      code: 'not_found',
      title: 'Not found',
      detail: 'The waitlist is served by the API here: POST /api/v1/beta/waitlist.',
      request_id: requestId,
    });
  }
  if (!allow(clientIp(request))) {
    serverLog('warn', 'waitlist rate limited', { code: 'rate_limited', request_id: requestId });
    return problem({
      status: 429,
      code: 'rate_limited',
      title: 'Too many requests',
      detail: 'Please wait a minute and try again.',
      request_id: requestId,
    });
  }
  let input: unknown;
  try {
    input = await request.json();
  } catch {
    serverLog('warn', 'waitlist body is not JSON', { code: 'bad_request', request_id: requestId });
    return problem({
      status: 400,
      code: 'bad_request',
      title: 'The request body must be JSON',
      request_id: requestId,
    });
  }
  const result = await joinWaitlist(database(), input, requestId);
  if (result.status === 202) {
    return Response.json(result.body, { status: 202, headers: { 'x-request-id': requestId } });
  }
  return problem(result.body as Problem);
}
