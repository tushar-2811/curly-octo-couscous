'use client';

import Link from 'next/link';
import { usePathname, useSearchParams } from 'next/navigation';
import { useEffect, useState } from 'react';
import {
  analyticsConfigured,
  applyIdentity,
  CONSENT_EVENT,
  GA_ID,
  getConsent,
  identify,
  setConsent,
  track,
  trackPageView,
  type Consent,
  type EventParams,
} from '@/lib/analytics';

export const OPEN_COOKIE_SETTINGS = 'ontenure:cookie-settings';

let tagLoaded = false;

/** Load the Google tag once, after consent. Advertising features stay off. */
function loadTag(): void {
  if (tagLoaded) return;
  tagLoaded = true;
  window.dataLayer = window.dataLayer ?? [];
  window.gtag = function gtag() {
    // gtag.js reads the `arguments` object itself, not an array.
    // eslint-disable-next-line prefer-rest-params
    window.dataLayer!.push(arguments);
  };
  window.gtag('consent', 'default', {
    analytics_storage: 'granted',
    ad_storage: 'denied',
    ad_user_data: 'denied',
    ad_personalization: 'denied',
  });
  window.gtag('js', new Date());
  window.gtag('config', GA_ID, {
    send_page_view: false,
    allow_google_signals: false,
    allow_ad_personalization_signals: false,
  });
  const script = document.createElement('script');
  script.async = true;
  script.src = `https://www.googletagmanager.com/gtag/js?id=${encodeURIComponent(GA_ID)}`;
  document.head.appendChild(script);
}

function useConsent(): Consent | null | undefined {
  // undefined until mounted: the server can't know the choice, so nothing renders before.
  const [consent, setState] = useState<Consent | null | undefined>(undefined);
  useEffect(() => {
    setState(getConsent());
    const onChange = (e: Event) => setState((e as CustomEvent<Consent | null>).detail);
    window.addEventListener(CONSENT_EVENT, onChange);
    return () => window.removeEventListener(CONSENT_EVENT, onChange);
  }, []);
  return consent;
}

/** `data-track-foo="bar"` → { foo: 'bar' } */
function dataParams(el: HTMLElement): EventParams {
  const params: EventParams = {};
  for (const [k, v] of Object.entries(el.dataset)) {
    if (k.startsWith('track') && k !== 'track' && k !== 'trackView' && v !== undefined) {
      const key = k
        .slice(5)
        .replace(/^./, (c) => c.toLowerCase())
        .replace(/[A-Z]/g, (c) => `_${c.toLowerCase()}`);
      params[key] = v;
    }
  }
  return params;
}

/**
 * Analytics for every page (in the root layout): loads Google Analytics once the visitor
 * allows it, sends a page view on each navigation, sends `data-track` clicks and
 * `data-track-view` sections as events, and shows the cookie banner until a choice is made.
 */
export function Analytics() {
  const consent = useConsent();
  const pathname = usePathname();
  const search = useSearchParams().toString();
  const [bannerOpen, setBannerOpen] = useState(false);

  useEffect(() => {
    if (!analyticsConfigured || consent !== 'granted') return;
    loadTag();
    applyIdentity();
  }, [consent]);

  useEffect(() => {
    setBannerOpen(analyticsConfigured && consent === null);
  }, [consent]);

  useEffect(() => {
    const open = () => setBannerOpen(analyticsConfigured);
    window.addEventListener(OPEN_COOKIE_SETTINGS, open);
    return () => window.removeEventListener(OPEN_COOKIE_SETTINGS, open);
  }, []);

  // A page view per navigation, once the new page has its title.
  useEffect(() => {
    if (consent !== 'granted') return;
    const t = window.setTimeout(trackPageView, 150);
    return () => window.clearTimeout(t);
  }, [pathname, search, consent]);

  // Clicks on anything marked data-track="event_name".
  useEffect(() => {
    const onClick = (e: MouseEvent) => {
      const el = (e.target as Element | null)?.closest<HTMLElement>('[data-track]');
      if (!el?.dataset.track) return;
      track(el.dataset.track, { ...dataParams(el), page_path: pathname });
    };
    document.addEventListener('click', onClick, { capture: true });
    return () => document.removeEventListener('click', onClick, { capture: true });
  }, [pathname]);

  // Sections marked data-track-view="name": one section_view each per page view.
  useEffect(() => {
    if (consent !== 'granted' || typeof IntersectionObserver === 'undefined') return;
    const seen = new Set<string>();
    const observer = new IntersectionObserver(
      (entries) => {
        for (const entry of entries) {
          const name = (entry.target as HTMLElement).dataset.trackView;
          // Seen = 40% of it, or half the screen for sections taller than the screen.
          const enough =
            entry.intersectionRatio >= 0.4 ||
            entry.intersectionRect.height >= window.innerHeight * 0.5;
          if (!entry.isIntersecting || !enough || !name || seen.has(name)) continue;
          seen.add(name);
          track('section_view', { section: name, page_path: pathname });
          observer.unobserve(entry.target);
        }
      },
      { threshold: [0, 0.1, 0.2, 0.3, 0.4, 0.5] },
    );
    document.querySelectorAll('[data-track-view]').forEach((el) => observer.observe(el));
    return () => observer.disconnect();
  }, [pathname, consent]);

  if (!bannerOpen) return null;
  return (
    <div
      role="dialog"
      aria-live="polite"
      aria-label="Cookie choice"
      className="fixed inset-x-3 bottom-3 z-50 mx-auto max-w-xl rounded-2xl border border-gray-300 bg-white p-4 shadow-lg sm:p-5"
    >
      <p className="text-sm leading-relaxed text-gray-800">
        May we use Google Analytics cookies to see how Ontenure is used? We send it internal ids,
        never your name or email. See our{' '}
        <Link href="/privacy#cookies" className="underline underline-offset-2 hover:text-black">
          Privacy Policy
        </Link>
        .
      </p>
      <div className="mt-3 flex flex-wrap gap-2">
        <button
          type="button"
          onClick={() => {
            setConsent('granted');
            setBannerOpen(false);
          }}
          className="h-9 rounded-md border border-black bg-black px-4 text-sm font-medium text-white hover:bg-gray-600"
        >
          Allow analytics
        </button>
        <button
          type="button"
          onClick={() => {
            setConsent('denied');
            setBannerOpen(false);
          }}
          className="h-9 rounded-md border border-gray-300 bg-white px-4 text-sm font-medium text-black hover:border-gray-600"
        >
          Decline
        </button>
      </div>
    </div>
  );
}

/** In the signed-in area: tells analytics who this is, as internal ids only. */
export function AnalyticsIdentity({
  memberId,
  orgId,
  role,
}: {
  memberId: string;
  orgId: string;
  role: string | null;
}) {
  useEffect(() => {
    identify({ memberId, orgId, role });
    return () => identify(null);
  }, [memberId, orgId, role]);
  return null;
}

/** Fires one event when it mounts (for outcomes a server page shows, like a sign-in error). */
export function TrackOnMount({ event, params }: { event: string; params?: EventParams }) {
  const key = JSON.stringify(params ?? {});
  useEffect(() => {
    track(event, JSON.parse(key) as EventParams);
  }, [event, key]);
  return null;
}
