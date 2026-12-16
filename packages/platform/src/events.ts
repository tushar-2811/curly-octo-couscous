/**
 * Product analytics events: what happened in the product, for the funnel and for Google
 * Analytics. Written to platform.product_events, in the caller's transaction where there is
 * one, so an event exists exactly when the change it describes does. The worker forwards
 * them to GA4 (apps/worker/src/analytics.ts).
 *
 * Events carry internal ids and small facts only. Keys that could hold personal data and
 * values that look like email addresses are dropped here, whatever the caller passes.
 */
import { createHash } from 'node:crypto';
import type { Database, Kysely, Tx } from '@aiw/db';
import type { AuditEntry, ActorContext } from './index';

export type EventValue = string | number | boolean;

export interface ProductEvent {
  name: string;
  source: 'web' | 'worker';
  orgId?: string | null;
  /** The person who did it, when a person did. */
  memberId?: string | null;
  /** The AI employee it is about, if any. */
  employeeId?: string | null;
  properties?: Record<string, EventValue | null | undefined>;
  /** Events with the same key are recorded once (a retried activity, a re-sent form). */
  dedupeKey?: string;
  occurredAt?: Date;
}

const NAME = /^[a-z][a-z0-9_]{0,39}$/;
const PERSONAL =
  /(e-?mail|name|phone|address|token|secret|password|body|text|message|comment|title)/i;
const EMAILISH = /[^\s@]+@[^\s@]+\.[^\s@]+/;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** At most 20 parameters, keys in GA's format, strings cut to 100 characters, no personal data. */
export function cleanProperties(
  properties: ProductEvent['properties'] = {},
): Record<string, EventValue> {
  const out: Record<string, EventValue> = {};
  for (const [rawKey, value] of Object.entries(properties)) {
    if (Object.keys(out).length >= 20) break;
    if (value === null || value === undefined) continue;
    const key = rawKey
      .toLowerCase()
      .replace(/[^a-z0-9_]/g, '_')
      .slice(0, 40);
    if (!NAME.test(key) || PERSONAL.test(key)) continue;
    if (typeof value === 'string') {
      if (EMAILISH.test(value)) continue;
      out[key] = value.slice(0, 100);
    } else if (typeof value === 'number') {
      if (Number.isFinite(value)) out[key] = value;
    } else if (typeof value === 'boolean') {
      out[key] = value;
    }
  }
  return out;
}

const idOrNull = (v: string | null | undefined) => (v && UUID.test(v) ? v : null);

/**
 * Record one product event. A bad name throws (a programming mistake, caught by tests);
 * a duplicate dedupe key is ignored.
 */
export async function trackEvent(db: Kysely<Database> | Tx, event: ProductEvent): Promise<void> {
  if (!NAME.test(event.name)) throw new Error(`trackEvent: bad event name "${event.name}"`);
  await db
    .insertInto('platform.product_events')
    .values({
      name: event.name,
      source: event.source,
      org_id: idOrNull(event.orgId),
      member_id: idOrNull(event.memberId),
      employee_id: idOrNull(event.employeeId),
      properties: JSON.stringify(cleanProperties(event.properties)),
      dedupe_key: event.dedupeKey ? event.dedupeKey.slice(0, 200) : null,
      ...(event.occurredAt ? { occurred_at: event.occurredAt } : {}),
    })
    .onConflict((oc) => oc.column('dedupe_key').doNothing())
    .execute();
}

/** A short, stable stand-in for a value that must not be stored as it is (an email). */
export function pseudonym(value: string): string {
  return createHash('sha256').update(value.trim().toLowerCase()).digest('hex').slice(0, 24);
}

type Details = Record<string, unknown>;
const str = (v: unknown) => (typeof v === 'string' ? v : undefined);
const len = (v: unknown) => (Array.isArray(v) ? v.length : undefined);

/**
 * Audited changes that are also product events: the audit log already records every change
 * people and AI employees make, so the funnel's steps come from there. `actor` says whether
 * the audit actor is a person (memberId) or the AI employee the event is about.
 */
const FROM_AUDIT: Record<
  string,
  {
    event: string;
    about?: 'resource';
    actor?: 'person' | 'employee';
    /** Where the change happens; the API unless said otherwise. */
    source?: 'web' | 'worker';
    properties?: (d: Details) => ProductEvent['properties'];
  }
> = {
  'auth.signed_in': { event: 'signed_in', properties: (d) => ({ method: str(d.method) }) },
  'organization.created': {
    event: 'org_created',
    properties: (d) => ({ has_domain: Boolean(d.domain) }),
  },
  'organization.updated': { event: 'org_updated' },
  'member.added': {
    event: 'person_added',
    properties: (d) => ({ role: str(d.role), member_type: str(d.type) }),
  },
  'member.joined': { event: 'person_joined' },
  'member.hired': {
    event: 'employee_hired',
    about: 'resource',
    properties: (d) => ({ role_key: str(d.role_key) }),
  },
  'member.state_changed': {
    event: 'employee_state_changed',
    about: 'resource',
    properties: (d) => ({ from: str(d.from), to: str(d.to) }),
  },
  'identity.link_started': { event: 'account_link_started', about: 'resource' },
  'identity.linked': {
    event: 'account_linked',
    about: 'resource',
    properties: (d) => ({ provider: str(d.provider), scopes: len(d.scopes) }),
  },
  'identity.link_failed': { event: 'account_link_failed', about: 'resource' },
  'identity.reauth_required': {
    event: 'account_reauth_required',
    about: 'resource',
    source: 'worker',
  },
  'identity.disconnected': { event: 'account_disconnected', about: 'resource' },
  'tool.connected': {
    event: 'tool_connected',
    about: 'resource',
    properties: (d) => ({ tool: str(d.kind), can_act: d.can_act === true }),
  },
  'tool.updated': { event: 'tool_updated', about: 'resource' },
  'tool.disconnected': {
    event: 'tool_disconnected',
    about: 'resource',
    properties: (d) => ({ tool: str(d.kind) }),
  },
  'repos.selected': {
    event: 'repos_selected',
    about: 'resource',
    properties: (d) => ({ repos: len(d.repos), removed: len(d.removed) }),
  },
  'repo.checked': {
    event: 'repo_checked',
    source: 'worker',
    properties: (d) => ({ status: str(d.status), stack: str(d.stack) }),
  },
  'repo.setup_changed': { event: 'repo_setup_changed' },
  'repo.keys_pasted': { event: 'repo_keys_added' },
  'org_unit.created': { event: 'team_created' },
  'code.asked': {
    event: 'code_question_answered',
    about: 'resource',
    source: 'worker',
    actor: 'employee',
    properties: (d) => ({ agent: str(d.agent), files: len(d.files) }),
  },
};

/** The product event an audited change implies, if it is one of the funnel's steps. */
export function eventFromAudit(ctx: ActorContext, entry: AuditEntry): ProductEvent | null {
  if (entry.outcome && entry.outcome !== 'success') return null;
  const rule = FROM_AUDIT[entry.action];
  if (!rule) return null;
  const details = (entry.details ?? {}) as Details;
  const memberType = str(details.type);
  // Adding an AI employee as a member is "employee_hired", not a person joining.
  if (entry.action === 'member.added' && memberType === 'ai') return null;
  const employeeId =
    rule.actor === 'employee'
      ? ctx.actorMemberId
      : rule.about === 'resource'
        ? (entry.resourceId ?? null)
        : null;
  return {
    name: rule.event,
    source: rule.source ?? 'web',
    orgId: ctx.orgId,
    memberId: rule.actor === 'employee' ? null : ctx.actorMemberId,
    employeeId,
    properties: rule.properties?.(details) ?? {},
  };
}
