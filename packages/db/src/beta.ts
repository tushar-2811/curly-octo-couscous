/**
 * Private beta access, for the people running Ontenure (uses DATABASE_URL, the owner role):
 *
 *   pnpm beta list [requested|approved|declined]   who asked for access (default: requested)
 *   pnpm beta approve <email>                      let this person register an organization
 *   pnpm beta approve @<domain>                    let anyone at this company domain register
 *   pnpm beta decline <email>                      mark a request declined
 *   pnpm beta revoke <email|@domain>               take access back (existing orgs keep working)
 *
 *   pnpm beta orgs                                 organizations, this month's tokens, limits
 *   pnpm beta pause <org domain|all> [reason]      off switch: no new AI work (runs finish)
 *   pnpm beta resume <org domain|all>
 *   pnpm beta limit <org domain> <tokens|none>     monthly model token limit
 *
 *   pnpm beta events [days]                        product funnel: events and organizations
 *
 * Approving doesn't email anyone: tell them yourself that they can sign in.
 */
import { baseEnvSchema, databaseEnvSchema, loadConfig } from '@aiw/config';
import { createLogger, resolveLogFormat } from '@aiw/logger';
import { sql } from 'kysely';
import { createDb } from './client';

const config = loadConfig(baseEnvSchema.extend(databaseEnvSchema.shape));
const logger = createLogger({
  service: 'beta',
  version: config.SERVICE_VERSION,
  env: config.APP_ENV,
  level: config.LOG_LEVEL,
  format: resolveLogFormat(config.LOG_FORMAT, config.NODE_ENV),
});

const [command = 'list', arg = '', ...rest] = process.argv.slice(2);
const out = (line: string) => process.stdout.write(`${line}\n`);

const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const DOMAIN = /^@[a-z0-9-]+(\.[a-z0-9-]+)+$/;

async function main(): Promise<number> {
  const db = createDb({ connectionString: config.DATABASE_URL, logger });
  try {
    const target = arg.trim().toLowerCase();
    if (command === 'list') {
      const status = (target || 'requested') as 'requested' | 'approved' | 'declined';
      if (!['requested', 'approved', 'declined'].includes(status)) {
        out('Use: pnpm beta list [requested|approved|declined]');
        return 2;
      }
      const rows = await db
        .selectFrom('platform.beta_waitlist')
        .selectAll()
        .where('status', '=', status)
        .orderBy('requested_at')
        .execute();
      const access = await db.selectFrom('platform.beta_access').selectAll().execute();
      out(`${rows.length} ${status}:`);
      for (const r of rows) {
        out(
          `- ${r.email} · ${r.name}, ${r.company}${r.role ? ` (${r.role})` : ''}${r.team_size ? ` · team ${r.team_size}` : ''} · ${r.requested_at.toISOString().slice(0, 10)}`,
        );
        if (r.use_case) out(`    ${r.use_case.replace(/\s+/g, ' ').slice(0, 200)}`);
      }
      out(
        `Access: ${access.length === 0 ? 'nobody yet' : access.map((a) => (a.kind === 'domain' ? `@${a.value}` : a.value)).join(', ')}`,
      );
      return 0;
    }

    if (command === 'approve') {
      if (!EMAIL.test(target) && !DOMAIN.test(target)) {
        out('Use: pnpm beta approve <email> or pnpm beta approve @company.com');
        return 2;
      }
      const domain = target.startsWith('@');
      const value = domain ? target.slice(1) : target;
      await db
        .insertInto('platform.beta_access')
        .values({ kind: domain ? 'domain' : 'email', value, note: null })
        .onConflict((oc) => oc.columns(['kind', 'value']).doNothing())
        .execute();
      const approved = await db
        .updateTable('platform.beta_waitlist')
        .set({ status: 'approved', decided_at: new Date(), updated_at: new Date() })
        .where((eb) => (domain ? eb('email', 'like', `%@${value}`) : eb('email', '=', value)))
        .where('status', '<>', 'approved')
        .returning('email')
        .execute();
      logger.info(
        { kind: domain ? 'domain' : 'email', waitlist: approved.length },
        'beta access approved',
      );
      out(
        `Approved ${target}.${approved.length ? ` Waitlist: ${approved.map((a) => a.email).join(', ')}.` : ''} Email them that they can sign in and create their organization.`,
      );
      return 0;
    }

    if (command === 'decline') {
      if (!EMAIL.test(target)) {
        out('Use: pnpm beta decline <email>');
        return 2;
      }
      const r = await db
        .updateTable('platform.beta_waitlist')
        .set({ status: 'declined', decided_at: new Date(), updated_at: new Date() })
        .where('email', '=', target)
        .executeTakeFirst();
      out(Number(r.numUpdatedRows) ? `Declined ${target}.` : `${target} isn't on the waitlist.`);
      return 0;
    }

    if (command === 'revoke') {
      const domain = target.startsWith('@');
      const value = domain ? target.slice(1) : target;
      const r = await db
        .deleteFrom('platform.beta_access')
        .where('kind', '=', domain ? 'domain' : 'email')
        .where('value', '=', value)
        .executeTakeFirst();
      logger.info(
        { kind: domain ? 'domain' : 'email', removed: Number(r.numDeletedRows) },
        'beta access revoked',
      );
      out(
        Number(r.numDeletedRows)
          ? `Revoked ${target}. Organizations already created keep working.`
          : `${target} had no access.`,
      );
      return 0;
    }

    if (command === 'events') {
      const days = Number(target || '30');
      if (!Number.isInteger(days) || days < 1 || days > 366) {
        out('Use: pnpm beta events [days]  (1–366, default 30)');
        return 2;
      }
      const r = await sql<{ name: string; events: string; orgs: string; last: Date }>`
        select name, count(*) as events, count(distinct org_id) as orgs, max(occurred_at) as last
        from platform.product_events
        where occurred_at > now() - make_interval(days => ${days})
        group by name
        order by count(*) desc
      `.execute(db);
      const pending = await sql<{ n: string }>`
        select count(*) as n from platform.product_events where forwarded_at is null
      `.execute(db);
      out(`Product events, last ${days} days (events · organizations · latest):`);
      if (r.rows.length === 0) out('  none yet');
      for (const row of r.rows) {
        out(
          `  ${row.name.padEnd(28)} ${row.events.padStart(7)} · ${row.orgs.padStart(4)} · ${row.last.toISOString().slice(0, 16).replace('T', ' ')}`,
        );
      }
      out(`Not yet sent to Google Analytics: ${pending.rows[0]?.n ?? '0'}`);
      return 0;
    }

    if (command === 'orgs') {
      const rows = await sql<{
        name: string;
        domain: string;
        paused: Date | null;
        reason: string | null;
        limit: string | null;
        used: string;
      }>`
        select o.name, o.domain, o.ai_paused_at as paused, o.ai_paused_reason as reason,
          o.monthly_token_limit::text as limit,
          (coalesce((select sum(coalesce(input_tokens, 0) + coalesce(output_tokens, 0))
              from conversations.message_decisions d
              where d.org_id = o.id and d.created_at >= date_trunc('month', now())), 0)
            + coalesce((select sum(coalesce(input_tokens, 0) + coalesce(output_tokens, 0))
              from conversations.outbound_messages m
              where m.org_id = o.id and m.created_at >= date_trunc('month', now())), 0)
            + coalesce((select sum(coalesce(input_tokens, 0) + coalesce(output_tokens, 0))
              from conversations.code_sessions s
              where s.org_id = o.id and s.created_at >= date_trunc('month', now())), 0))::text as used
        from workforce.organizations o
        order by o.created_at
      `.execute(db);
      const n = (v: string | null) => (v === null ? 'no limit' : Number(v).toLocaleString('en-US'));
      for (const r of rows.rows) {
        out(
          `- ${r.domain} · ${r.name} · ${n(r.used)} of ${n(r.limit)} tokens this month${r.paused ? ` · PAUSED${r.reason ? ` (${r.reason})` : ''}` : ''}`,
        );
      }
      return 0;
    }

    if (command === 'pause' || command === 'resume') {
      if (!target) {
        out(`Use: pnpm beta ${command} <org domain|all>${command === 'pause' ? ' [reason]' : ''}`);
        return 2;
      }
      const reason = rest.join(' ').trim().slice(0, 500) || null;
      let q = db
        .updateTable('workforce.organizations')
        .set(
          command === 'pause'
            ? { ai_paused_at: new Date(), ai_paused_reason: reason }
            : { ai_paused_at: null, ai_paused_reason: null },
        );
      if (target !== 'all') q = q.where('domain', '=', target);
      const r = await q.returning('domain').execute();
      logger.warn({ command, target, organizations: r.length }, `ai work ${command}d`);
      out(
        r.length
          ? `${command === 'pause' ? 'Paused' : 'Resumed'} AI work for ${r.map((x) => x.domain).join(', ')}.${command === 'pause' ? ' Runs already going finish; nothing new starts.' : ''}`
          : `No organization with the domain ${target}.`,
      );
      return r.length ? 0 : 1;
    }

    if (command === 'limit') {
      const value = rest[0]?.trim().toLowerCase();
      const limit = value === 'none' ? null : Number(value?.replace(/[_,]/g, ''));
      if (!target || (limit !== null && (!Number.isInteger(limit) || limit < 0))) {
        out('Use: pnpm beta limit <org domain> <tokens|none>, e.g. 100000000');
        return 2;
      }
      const r = await db
        .updateTable('workforce.organizations')
        .set({ monthly_token_limit: limit })
        .where('domain', '=', target)
        .returning('domain')
        .execute();
      logger.info({ target, limit }, 'monthly token limit set');
      out(
        r.length
          ? `${target}: ${limit === null ? 'no limit' : `${limit.toLocaleString('en-US')} tokens a month`}.`
          : `No organization with the domain ${target}.`,
      );
      return r.length ? 0 : 1;
    }

    out(
      'Commands: list, approve, decline, revoke, orgs, pause, resume, limit (see packages/db/src/beta.ts)',
    );
    return 2;
  } finally {
    await db.destroy();
  }
}

main().then(
  (code) => process.exit(code),
  (err: unknown) => {
    logger.error({ err }, 'beta command failed');
    process.exit(1);
  },
);
