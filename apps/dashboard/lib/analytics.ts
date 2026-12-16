'use client';

/**
 * Product analytics in the browser: Google Analytics 4, only after the visitor allows it.
 *
 * - `track(name, params)` sends a custom event. Names are snake_case, at most 40 characters.
 *   Parameters are cleaned first: no names, emails or free text, strings cut to 100
 *   characters, at most 20 per event (GA's limits).
 * - Nothing is sent, and the Google tag is not even loaded, until the visitor accepts
 *   analytics in the cookie banner. Events before that are dropped, not queued.
 * - The measurement id is NEXT_PUBLIC_GA_MEASUREMENT_ID, fixed at build time. Without it
 *   analytics is off and the banner never shows.
 *
 * The events themselves are listed in docs/analytics.md.
 */

export const GA_ID = process.env.NEXT_PUBLIC_GA_MEASUREMENT_ID?.trim() || '';
export const analyticsConfigured = /^G-[A-Z0-9]{4,20}$/.test(GA_ID);

export type Consent = 'granted' | 'denied';
type Param = string | number | boolean;
export type EventParams = Record<string, Param | null | undefined>;

const CONSENT_KEY = 'ontenure_analytics_consent';
export const CONSENT_EVENT = 'ontenure:consent';

declare global {
  interface Window {
    dataLayer?: unknown[];
    gtag?: (...args: unknown[]) => void;
  }
}

export function getConsent(): Consent | null {
  if (typeof window === 'undefined') return null;
  try {
    const v = window.localStorage.getItem(CONSENT_KEY);
    return v === 'granted' || v === 'denied' ? v : null;
  } catch {
    return null;
  }
}

/** Save the visitor's choice; `null` forgets it, so the banner asks again. */
export function setConsent(value: Consent | null): void {
  try {
    if (value) window.localStorage.setItem(CONSENT_KEY, value);
    else window.localStorage.removeItem(CONSENT_KEY);
  } catch {
    // Private mode without storage: the choice lasts for this page only.
  }
  window.gtag?.('consent', 'update', {
    analytics_storage: value === 'granted' ? 'granted' : 'denied',
  });
  if (value !== 'granted') clearGaCookies();
  window.dispatchEvent(new CustomEvent(CONSENT_EVENT, { detail: value }));
}

/** Withdrawing consent removes the cookies Google Analytics set. */
function clearGaCookies(): void {
  const host = window.location.hostname;
  const domains = ['', host, `.${host}`, `.${host.split('.').slice(-2).join('.')}`];
  for (const c of document.cookie.split(';')) {
    const name = c.split('=')[0]?.trim();
    if (!name || !(name === '_ga' || name.startsWith('_ga_') || name === '_gid')) continue;
    for (const d of domains) {
      document.cookie = `${name}=; Max-Age=0; path=/${d ? `; domain=${d}` : ''}`;
    }
  }
}

/** Analytics may send now: configured, allowed, and the tag is in place. */
function active(): boolean {
  return analyticsConfigured && getConsent() === 'granted' && typeof window.gtag === 'function';
}

const NAME = /^[a-z][a-z0-9_]{0,39}$/;
/** Keys that could carry personal data are never sent, whatever a caller passes. */
const PERSONAL = /(e-?mail|name|phone|address|token|secret|password|body|text|message|comment)/i;
/** Values that look like an email address are dropped too. */
const EMAILISH = /[^\s@]+@[^\s@]+\.[^\s@]+/;

export function cleanParams(params: EventParams = {}): Record<string, Param> {
  const out: Record<string, Param> = {};
  for (const [rawKey, value] of Object.entries(params)) {
    if (Object.keys(out).length >= 20) break;
    if (value === null || value === undefined) continue;
    const key = rawKey
      .toLowerCase()
      .replace(/[^a-z0-9_]/g, '_')
      .slice(0, 40);
    if (!NAME.test(key) || (PERSONAL.test(key) && key !== 'page_title')) continue;
    if (typeof value === 'string') {
      if (EMAILISH.test(value)) continue;
      out[key] = value.slice(0, 100);
    } else if (typeof value === 'number') {
      if (Number.isFinite(value)) out[key] = value;
    } else {
      out[key] = value;
    }
  }
  return out;
}

/** Send one custom event. Never throws; an event with a bad name is dropped. */
export function track(name: string, params?: EventParams): void {
  if (typeof window === 'undefined') return;
  if (!NAME.test(name) || !active()) return;
  const clean = cleanParams(params);
  try {
    window.gtag!('event', name, clean);
  } catch {
    // Analytics must never break the page.
  }
}

/** The URL GA sees: path plus campaign parameters only, so ids or errors in queries stay out. */
export function pageLocation(): string {
  const url = new URL(window.location.href);
  const kept = new URLSearchParams();
  for (const [k, v] of url.searchParams) {
    if (/^(utm_[a-z]+|ref|gclid)$/.test(k)) kept.set(k, v.slice(0, 100));
  }
  const q = kept.toString();
  return `${url.origin}${templatePath(url.pathname)}${q ? `?${q}` : ''}`;
}

const UUID = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi;

/** /employees/0193…/inbox → /employees/:id/inbox, so pages group together in reports. */
export function templatePath(path: string): string {
  return path.split('?')[0]!.replace(UUID, ':id');
}

export function trackPageView(): void {
  track('page_view', {
    page_location: pageLocation(),
    page_path: templatePath(window.location.pathname),
    page_title: document.title,
  });
}

interface Identity {
  memberId: string;
  orgId: string;
  role: string | null;
}
let identity: Identity | null = null;

/** Who is signed in, as internal ids only. Applied now, and again when the tag loads. */
export function identify(next: Identity | null): void {
  identity = next;
  applyIdentity();
}

export function applyIdentity(): void {
  if (!active() || !identity) return;
  window.gtag!('config', GA_ID, { user_id: identity.memberId, send_page_view: false });
  window.gtag!('set', 'user_properties', {
    org_id: identity.orgId,
    member_role: identity.role ?? 'none',
  });
}

/**
 * What a dashboard API call means, as an event: the key steps of the product's funnel get
 * their own names, everything else is `app_action` with the route.
 */
const ACTIONS: {
  method: string;
  path: RegExp;
  event: string;
  params?: (m: RegExpMatchArray) => EventParams;
}[] = [
  { method: 'POST', path: /^\/v1\/beta\/waitlist$/, event: 'generate_lead' },
  {
    method: 'POST',
    path: /^\/v1\/auth\/dev-login$/,
    event: 'login',
    params: () => ({ method: 'dev' }),
  },
  { method: 'POST', path: /^\/v1\/auth\/logout$/, event: 'logout' },
  { method: 'POST', path: /^\/v1\/orgs$/, event: 'sign_up', params: () => ({ method: 'google' }) },
  { method: 'PATCH', path: /^\/v1\/orgs\/current$/, event: 'org_renamed' },
  { method: 'POST', path: /^\/v1\/employees$/, event: 'employee_hired' },
  { method: 'PATCH', path: /^\/v1\/employees\/:id$/, event: 'employee_profile_updated' },
  {
    method: 'POST',
    path: /^\/v1\/employees\/:id\/(suspend|resume|terminate)$/,
    event: 'employee_state_changed',
    params: (m) => ({ change: m[1] }),
  },
  { method: 'PUT', path: /^\/v1\/employees\/:id\/company-email$/, event: 'company_email_set' },
  {
    method: 'POST',
    path: /^\/v1\/employees\/:id\/identities\/link-start$/,
    event: 'account_link_started',
  },
  {
    method: 'POST',
    path: /^\/v1\/employees\/:id\/identities\/:id\/disconnect$/,
    event: 'account_disconnected',
  },
  {
    method: 'POST',
    path: /^\/v1\/employees\/:id\/onboarding\/continue$/,
    event: 'onboarding_continued',
  },
  {
    method: 'POST',
    path: /^\/v1\/employees\/:id\/tools\/([a-z_]+)$/,
    event: 'tool_connected',
    params: (m) => ({ tool: m[1] }),
  },
  {
    method: 'DELETE',
    path: /^\/v1\/employees\/:id\/tools\/([a-z_]+)$/,
    event: 'tool_disconnected',
    params: (m) => ({ tool: m[1] }),
  },
  {
    method: 'PATCH',
    path: /^\/v1\/employees\/:id\/tools\/([a-z_]+)$/,
    event: 'tool_settings_changed',
    params: (m) => ({ tool: m[1] }),
  },
  {
    method: 'POST',
    path: /^\/v1\/employees\/:id\/tools\/([a-z_]+)\/check$/,
    event: 'tool_checked',
    params: (m) => ({ tool: m[1] }),
  },
  {
    method: 'PUT',
    path: /^\/v1\/integrations\/([a-z_]+)$/,
    event: 'integration_configured',
    params: (m) => ({ tool: m[1] }),
  },
  { method: 'PUT', path: /^\/v1\/employees\/:id\/repos$/, event: 'repos_selected' },
  { method: 'POST', path: /^\/v1\/repo-setups\/:id\/check$/, event: 'repo_check_started' },
  { method: 'PATCH', path: /^\/v1\/repo-setups\/:id$/, event: 'repo_setup_changed' },
  { method: '*', path: /^\/v1\/repo-setups\/:id\/keys/, event: 'repo_keys_changed' },
  { method: 'POST', path: /^\/v1\/members$/, event: 'person_added' },
  { method: 'PATCH', path: /^\/v1\/members\/:id$/, event: 'person_updated' },
  { method: 'POST', path: /^\/v1\/org-units$/, event: 'team_created' },
  { method: 'PATCH', path: /^\/v1\/org-units\/:id$/, event: 'team_updated' },
  { method: 'DELETE', path: /^\/v1\/org-units\/:id$/, event: 'team_deleted' },
  { method: 'POST', path: /^\/v1\/employees\/:id\/inbox\/test$/, event: 'test_message_sent' },
  { method: 'POST', path: /^\/v1\/employees\/:id\/memory\/extract$/, event: 'memory_extracted' },
];

/**
 * Called by clientFetch after every call that changes something (not GETs): the named event
 * on success, `app_action_failed` with the error code otherwise.
 */
export function trackApiCall(
  method: string,
  path: string,
  outcome: { ok: true } | { ok: false; status: number; code: string },
  extra?: EventParams,
): void {
  const m = method.toUpperCase();
  if (m === 'GET' || m === 'HEAD') return;
  const route = templatePath(path);
  const action = `${m} ${route}`;
  const known = ACTIONS.find((a) => (a.method === '*' || a.method === m) && a.path.test(route));
  if (!outcome.ok) {
    track('app_action_failed', {
      action,
      event: known?.event,
      status: outcome.status,
      error_code: outcome.code,
    });
    return;
  }
  if (!known) {
    track('app_action', { action });
    return;
  }
  const match = route.match(known.path);
  track(known.event, { ...(match && known.params ? known.params(match) : {}), ...extra });
}
