import { createHash } from 'node:crypto';
import {
  asApp,
  type Database,
  type Kysely,
  type ProductEventsTable,
  type Selectable,
} from '@aiw/db';
import type { Logger } from '@aiw/logger';

export interface GaSettings {
  measurementId: string;
  apiSecret: string;
  /** Tests point this at a fake; GA's EU endpoint also works. */
  endpoint?: string;
}

type Row = Selectable<ProductEventsTable>;

const ENDPOINT = 'https://www.google-analytics.com/mp/collect';
/** GA accepts events up to 72 hours old; older ones are marked done without sending. */
const MAX_AGE_MS = 71 * 3600 * 1000;
/** A request carries at most 25 events. */
const PER_REQUEST = 25;
/** An event that failed this often stays in the table and is no longer sent. */
export const MAX_ATTEMPTS = 5;

/**
 * GA's client id is "number.number". Server events use one derived from the person (or the
 * organization), so a person's events group together; the browser's own id is separate,
 * and GA joins them by user_id.
 */
export function clientIdFor(key: string): string {
  const h = createHash('sha256').update(`ontenure:${key}`).digest();
  return `${h.readUInt32BE(0)}.${h.readUInt32BE(4)}`;
}

function payload(rows: Row[]) {
  const first = rows[0]!;
  const micros = (d: Date) => String(d.getTime() * 1000);
  return {
    client_id: clientIdFor(first.member_id ?? first.org_id ?? first.id),
    ...(first.member_id ? { user_id: first.member_id } : {}),
    timestamp_micros: micros(first.occurred_at),
    ...(first.org_id ? { user_properties: { org_id: { value: first.org_id } } } : {}),
    events: rows.map((r) => ({
      name: r.name,
      timestamp_micros: micros(r.occurred_at),
      params: {
        ...r.properties,
        event_source: r.source,
        ...(r.org_id ? { org_id: r.org_id } : {}),
        ...(r.employee_id ? { employee_id: r.employee_id } : {}),
        // Without it GA leaves server events out of engagement reports.
        engagement_time_msec: 1,
      },
    })),
  };
}

/**
 * Send stored product events to Google Analytics (Measurement Protocol). Runs every minute
 * in the worker when GA_MEASUREMENT_ID and GA_API_SECRET are set. Each event is sent once:
 * marked forwarded after GA accepts it, retried up to MAX_ATTEMPTS times otherwise.
 */
export async function forwardProductEvents(deps: {
  db: Kysely<Database>;
  ga: GaSettings;
  logger: Logger;
  fetch?: typeof fetch;
  batch?: number;
  now?: () => Date;
}): Promise<{ sent: number; skipped: number; failed: number }> {
  const doFetch = deps.fetch ?? fetch;
  const now = deps.now?.() ?? new Date();
  const rows = await asApp(deps.db, (trx) =>
    trx
      .selectFrom('platform.product_events')
      .selectAll()
      .where('forwarded_at', 'is', null)
      .where('forward_attempts', '<', MAX_ATTEMPTS)
      .orderBy('id')
      .limit(deps.batch ?? 500)
      .execute(),
  );
  if (rows.length === 0) return { sent: 0, skipped: 0, failed: 0 };

  const done = async (ids: string[]) => {
    if (ids.length === 0) return;
    await asApp(deps.db, (trx) =>
      trx
        .updateTable('platform.product_events')
        .set({ forwarded_at: now })
        .where('id', 'in', ids)
        .execute(),
    );
  };
  const retry = async (ids: string[]) => {
    await asApp(deps.db, (trx) =>
      trx
        .updateTable('platform.product_events')
        .set((eb) => ({ forward_attempts: eb('forward_attempts', '+', 1) }))
        .where('id', 'in', ids)
        .execute(),
    );
  };

  const stale = rows.filter((r) => now.getTime() - r.occurred_at.getTime() > MAX_AGE_MS);
  await done(stale.map((r) => r.id));

  const groups = new Map<string, Row[]>();
  for (const r of rows) {
    if (stale.includes(r)) continue;
    const key = r.member_id ?? r.org_id ?? r.id;
    groups.set(key, [...(groups.get(key) ?? []), r]);
  }

  const url = new URL(deps.ga.endpoint ?? ENDPOINT);
  url.searchParams.set('measurement_id', deps.ga.measurementId);
  url.searchParams.set('api_secret', deps.ga.apiSecret);

  let sent = 0;
  let failed = 0;
  for (const group of groups.values()) {
    for (let i = 0; i < group.length; i += PER_REQUEST) {
      const chunk = group.slice(i, i + PER_REQUEST);
      const ids = chunk.map((r) => r.id);
      try {
        const res = await doFetch(url, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify(payload(chunk)),
          signal: AbortSignal.timeout(10_000),
        });
        if (!res.ok) throw new Error(`Google Analytics answered ${res.status}`);
        await done(ids);
        sent += chunk.length;
      } catch (err) {
        failed += chunk.length;
        await retry(ids);
        deps.logger.warn(
          { err: err instanceof Error ? err.message : String(err), events: chunk.length },
          'could not send product events to Google Analytics; will retry',
        );
      }
    }
  }
  const result = { sent, skipped: stale.length, failed };
  deps.logger.info(result, 'product events forwarded to Google Analytics');
  return result;
}
