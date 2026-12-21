'use client';

import { ArrowRight, Check } from 'lucide-react';
import Link from 'next/link';
import { useEffect, useState } from 'react';
import { track } from '@/lib/analytics';
import {
  CURRENCIES,
  type Currency,
  defaultCurrency,
  formatPrice,
  PRICE_PER_EMPLOYEE,
} from '@/lib/pricing';
import { CONTACT_EMAIL } from '@/lib/site';

const ROLES = ['Frontend engineer', 'Backend engineer', 'QA engineer'];

const INCLUDED = [
  'Takes Jira tickets and works them from start to finish',
  'Opens pull requests in GitHub or Bitbucket, with your checks run',
  'Answers reviews and fixes what QA sends back',
  'Talks with your team in Google Chat and Gmail',
  'Screenshots and reports as evidence, in its own Google Drive',
  'Guardrails: one task at a time, sandboxed code, review rules',
  'AI usage for full-time work, with a monthly limit and no surprise bills',
];

const LARGER = [
  'Volume pricing from 10 AI employees',
  'Help setting up your tools and first tickets',
  'Early access to new roles',
  'A direct line to the team building Ontenure',
];

/** The currency switch and the two plans. USD by default; INR in India's time zone. */
export function PricingPlans({ signedIn }: { signedIn: boolean }) {
  const [currency, setCurrency] = useState<Currency>('USD');

  // Read the time zone after the first render, so the server and browser HTML match.
  useEffect(() => {
    let timeZone: string | undefined;
    try {
      timeZone = Intl.DateTimeFormat().resolvedOptions().timeZone;
    } catch {
      timeZone = undefined;
    }
    setCurrency(defaultCurrency(timeZone));
  }, []);

  const choose = (next: Currency) => {
    if (next === currency) return;
    setCurrency(next);
    track('pricing_currency', { currency: next });
  };

  const primary = signedIn
    ? { href: '/overview', label: 'Open dashboard', track: 'open_dashboard' }
    : { href: '/#waitlist', label: 'Join the beta, free', track: 'join_beta' };

  return (
    <div>
      <div className="flex justify-center">
        <div
          role="radiogroup"
          aria-label="Currency"
          className="inline-flex rounded-full border border-gray-300 bg-[#fafafa] p-1"
        >
          {CURRENCIES.map((c) => (
            <button
              key={c}
              type="button"
              role="radio"
              aria-checked={currency === c}
              onClick={() => choose(c)}
              className={`rounded-full px-4 py-1.5 font-mono text-xs font-medium transition-colors ${
                currency === c ? 'bg-black text-white' : 'text-gray-600 hover:text-black'
              }`}
            >
              {c === 'USD' ? '$ USD' : '₹ INR'}
            </button>
          ))}
        </div>
      </div>

      <div className="mt-10 grid gap-6 lg:grid-cols-[1.35fr_1fr]">
        <article className="bg-night-grid flex flex-col rounded-3xl border border-black bg-black p-8 text-white sm:p-10">
          <div className="flex flex-wrap items-center justify-between gap-3">
            <h2 className="text-lg font-semibold">AI employee</h2>
            <span className="rounded-full border border-white/25 px-3 py-1 font-mono text-[11px] font-medium uppercase tracking-wider text-white/80">
              Free during the beta
            </span>
          </div>
          <p className="mt-6 flex items-baseline gap-2">
            <span className="text-5xl font-bold tracking-tight sm:text-6xl" aria-live="polite">
              {formatPrice(PRICE_PER_EMPLOYEE[currency], currency)}
            </span>
            <span className="text-sm text-white/60">per AI employee / month</span>
          </p>
          <p className="mt-2 text-sm text-white/60">
            Hire as many as you need. Plus taxes where they apply.
          </p>
          <ul className="mt-6 flex flex-wrap gap-2" aria-label="Roles you can hire">
            {ROLES.map((r) => (
              <li
                key={r}
                className="rounded-full bg-white/10 px-3 py-1 text-xs font-medium text-white"
              >
                {r}
              </li>
            ))}
          </ul>
          <ul className="mt-8 space-y-3">
            {INCLUDED.map((item) => (
              <li key={item} className="flex gap-3 text-sm leading-relaxed text-white/80">
                <Check className="mt-0.5 size-4 shrink-0 text-white" aria-hidden />
                {item}
              </li>
            ))}
          </ul>
          <div className="mt-auto pt-10">
            <Link
              href={primary.href}
              data-track="cta_click"
              data-track-location="pricing"
              data-track-label={primary.track}
              className="group inline-flex w-full items-center justify-center gap-2 rounded-full bg-white px-6 py-3 text-sm font-semibold text-black transition-colors hover:bg-gray-100 sm:w-auto"
            >
              {primary.label}
              <ArrowRight
                className="size-4 transition-transform group-hover:translate-x-0.5"
                aria-hidden
              />
            </Link>
          </div>
        </article>

        <article className="flex flex-col rounded-3xl border border-gray-300 bg-white p-8 sm:p-10">
          <h2 className="text-lg font-semibold">Larger teams</h2>
          <p className="mt-6 text-5xl font-bold tracking-tight sm:text-6xl">Custom</p>
          <p className="mt-2 text-sm text-gray-600">For companies hiring 10 or more.</p>
          <ul className="mt-8 space-y-3">
            {LARGER.map((item) => (
              <li key={item} className="flex gap-3 text-sm leading-relaxed text-gray-600">
                <Check className="mt-0.5 size-4 shrink-0 text-black" aria-hidden />
                {item}
              </li>
            ))}
          </ul>
          <div className="mt-auto pt-10">
            <a
              href={`mailto:${CONTACT_EMAIL}?subject=${encodeURIComponent('Ontenure for a larger team')}`}
              data-track="cta_click"
              data-track-location="pricing"
              data-track-label="talk_to_us"
              className="inline-flex w-full items-center justify-center rounded-full border border-gray-300 px-6 py-3 text-sm font-semibold text-black transition-colors hover:border-black sm:w-auto"
            >
              Talk to us
            </a>
          </div>
        </article>
      </div>
    </div>
  );
}
