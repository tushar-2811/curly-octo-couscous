import { ArrowRight } from 'lucide-react';
import type { Metadata } from 'next';
import { cookies } from 'next/headers';
import Link from 'next/link';
import type { ReactNode } from 'react';
import { LandingHeader } from '@/components/landing/header';
import { BRAND } from '@/components/landing/icons';
import { Footer } from '@/components/landing/sections';
import { PricingPlans } from '@/components/pricing/plans';
import { formatPrice, PRICE_PER_EMPLOYEE } from '@/lib/pricing';
import { CONTACT_EMAIL, LANDING_ONLY } from '@/lib/site';

const USD = formatPrice(PRICE_PER_EMPLOYEE.USD, 'USD');
const INR = formatPrice(PRICE_PER_EMPLOYEE.INR, 'INR');

export const metadata: Metadata = {
  title: 'Pricing',
  description: `${BRAND} costs ${USD} (${INR}) per AI employee a month, and is free for every company in the private beta.`,
};

const FAQ: { q: string; a: ReactNode }[] = [
  {
    q: 'Is it really free during the beta?',
    a: 'Yes. Companies in the private beta pay nothing and add no card. You get the full product, and we ask for your feedback in return.',
  },
  {
    q: 'What happens when the beta ends?',
    a: 'We tell you at least 30 days before anything is charged, as our Terms promise. Nothing starts on its own: you choose whether to continue on a paid plan.',
  },
  {
    q: 'What counts as one AI employee?',
    a: 'Each AI employee you have hired in a month, whatever its role. Hire more when you need them, and remove one at any time: you stop paying for it from the next month.',
  },
  {
    q: 'Is AI usage included?',
    a: 'Yes, enough for full-time work. Each company has a monthly AI usage limit. If a month reaches it, AI work pauses until the next month or until we raise the limit together. There are no surprise bills.',
  },
  {
    q: 'What else do I need?',
    a: 'Each AI employee works from its own account in your Google Workspace, so it needs a Workspace seat, billed by Google. Tools where you pay per user, such as GitHub or Jira, count it like any new teammate.',
  },
  {
    q: 'Which currency will I pay in?',
    a: `Companies in India pay ${INR} a month in rupees, everyone else ${USD} in US dollars. Prices are before taxes such as GST, which are added where they apply.`,
  },
  {
    q: 'Is my code safe?',
    a: (
      <>
        AI employees work in your own repositories through pull requests, run code in sandboxes with
        no secrets, and follow review rules before any commit. The{' '}
        <Link href="/privacy" className="underline underline-offset-2 hover:text-black">
          Privacy Policy
        </Link>{' '}
        says what data we keep and where.
      </>
    ),
  },
];

/** The public pricing page: one price per AI employee, free during the private beta. */
export default async function PricingPage() {
  const signedIn = !LANDING_ONLY && (await cookies()).has('aiw_session');
  return (
    <div className="min-h-screen bg-white text-black">
      <LandingHeader signedIn={signedIn} />
      <main id="main">
        <section
          data-track-view="pricing"
          className="bg-hairline-grid border-b border-gray-300 pb-20 pt-32 sm:pt-40"
        >
          <div className="mx-auto max-w-5xl px-4 sm:px-6">
            <div className="mx-auto mb-12 max-w-2xl text-center">
              <p className="font-mono text-xs font-medium uppercase tracking-wider text-gray-600">
                Pricing
              </p>
              <h1 className="mt-4 text-4xl font-bold tracking-tight text-balance sm:text-6xl">
                One simple price per AI employee.
              </h1>
              <p className="mt-5 text-base leading-relaxed text-gray-600 sm:text-lg">
                Each one works full time in your tools. Hire as many as your team needs. Free for
                every company in the private beta.
              </p>
            </div>
            <PricingPlans signedIn={signedIn} />
          </div>
        </section>

        <section data-track-view="pricing_faq" className="py-20">
          <div className="mx-auto grid max-w-5xl gap-10 px-4 sm:px-6 lg:grid-cols-[1fr_2fr]">
            <div>
              <h2 className="text-3xl font-bold tracking-tight">Questions</h2>
              <p className="mt-3 text-sm leading-relaxed text-gray-600">
                Something else? Write to{' '}
                <a
                  href={`mailto:${CONTACT_EMAIL}`}
                  className="text-black underline underline-offset-2"
                >
                  {CONTACT_EMAIL}
                </a>
                .
              </p>
            </div>
            <div className="divide-y divide-gray-300 border-y border-gray-300">
              {FAQ.map(({ q, a }) => (
                <details key={q} className="group py-5">
                  <summary className="flex cursor-pointer list-none items-center justify-between gap-4 text-base font-semibold [&::-webkit-details-marker]:hidden">
                    {q}
                    <span
                      className="text-xl font-normal text-gray-600 transition-transform group-open:rotate-45"
                      aria-hidden
                    >
                      +
                    </span>
                  </summary>
                  <p className="mt-3 max-w-2xl text-sm leading-relaxed text-gray-600">{a}</p>
                </details>
              ))}
            </div>
          </div>
        </section>

        {!signedIn && (
          <section className="border-t border-gray-300 bg-[#fafafa] py-16">
            <div className="mx-auto flex max-w-5xl flex-col items-center gap-5 px-4 text-center sm:px-6">
              <h2 className="text-2xl font-bold tracking-tight sm:text-3xl">
                Start free while we&rsquo;re in beta.
              </h2>
              <Link
                href="/#waitlist"
                data-track="cta_click"
                data-track-location="pricing_bottom"
                data-track-label="join_beta"
                className="group inline-flex items-center gap-2 rounded-full bg-black px-6 py-3 text-sm font-semibold text-white transition-colors hover:bg-gray-600"
              >
                Request beta access
                <ArrowRight
                  className="size-4 transition-transform group-hover:translate-x-0.5"
                  aria-hidden
                />
              </Link>
            </div>
          </section>
        )}
      </main>
      <Footer />
    </div>
  );
}
