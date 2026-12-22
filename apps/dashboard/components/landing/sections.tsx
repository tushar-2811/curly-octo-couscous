import {
  ArrowRight,
  BadgeCheck,
  Box,
  Code2,
  KeyRound,
  Megaphone,
  ScrollText,
  Server,
  ShieldCheck,
  TestTube2,
  UserRound,
  Palette,
  Receipt,
} from 'lucide-react';
import Link from 'next/link';
import type { ReactNode } from 'react';
import { CookieSettingsLink } from '@/components/analytics/cookie-settings-link';
import { CONTACT_EMAIL, LANDING_ONLY } from '@/lib/site';
import { LiveDot } from './header';
import { BRAND, Logo } from './icons';
import { Reveal } from './reveal';

const GUARDRAILS = [
  {
    Icon: Box,
    title: 'Codes in a sandbox',
    text: 'Every task runs in a fresh, throwaway copy of your repository with the internet switched off.',
  },
  {
    Icon: KeyRound,
    title: 'Your keys stay out',
    text: 'Secrets reach only the step that needs them. The AI never sees them, and they are scrubbed from logs.',
  },
  {
    Icon: UserRound,
    title: 'Its own accounts',
    text: 'It works under its own Jira, Git and Google accounts, with only the access you grant. Revoke it any time.',
  },
  {
    Icon: BadgeCheck,
    title: 'Checked before you see it',
    text: 'Your lint, type checks, tests and build must pass before a pull request is opened.',
  },
  {
    Icon: ScrollText,
    title: 'Every action logged',
    text: 'Each message, change and decision is in the audit log, with who asked and why.',
  },
  {
    Icon: Megaphone,
    title: 'Honest when it can’t',
    text: 'If it can’t start or finish, it says so on the ticket instead of pretending. Merged pull requests are left alone.',
  },
];

export function Guardrails() {
  return (
    <section
      id="guardrails"
      data-track-view="guardrails"
      className="scroll-mt-16 border-b border-gray-300 bg-[#fafafa] py-24"
    >
      <div className="mx-auto max-w-5xl px-4 sm:px-6">
        <Reveal className="mx-auto mb-14 max-w-2xl text-center">
          <span className="font-mono text-xs font-semibold tracking-widest text-gray-600 uppercase">
            Guardrails
          </span>
          <h2 className="mt-3 text-3xl font-bold tracking-tight text-balance sm:text-4xl">
            Works on its own. Safe by design.
          </h2>
          <p className="mt-3 text-sm leading-relaxed text-gray-600 sm:text-base">
            No approval queues to babysit. The limits are built in, so it can move fast without
            putting your code or your keys at risk.
          </p>
        </Reveal>
        <div className="grid gap-px overflow-hidden rounded-2xl border border-gray-300 bg-gray-300 sm:grid-cols-2 lg:grid-cols-3">
          {GUARDRAILS.map((g, i) => (
            <Reveal key={g.title} delay={i * 60} className="bg-white">
              <div className="group h-full p-6 transition-colors hover:bg-[#fafafa]">
                <span className="mb-4 flex size-9 items-center justify-center rounded-lg border border-gray-300 bg-white transition-colors group-hover:border-black group-hover:bg-black group-hover:text-white">
                  <g.Icon className="size-4" aria-hidden />
                </span>
                <h3 className="text-sm font-semibold">{g.title}</h3>
                <p className="mt-1.5 text-sm leading-relaxed text-gray-600">{g.text}</p>
              </div>
            </Reveal>
          ))}
        </div>
      </div>
    </section>
  );
}

const AVAILABLE_ROLES = [
  {
    Icon: Server,
    key: 'backend',
    title: 'Vinay · Backend engineer',
    text: 'Node.js APIs, data and services. Writes the tests, keeps migrations safe and posts the test results on the ticket.',
  },
  {
    Icon: TestTube2,
    key: 'qa',
    title: 'QA engineer',
    text: 'Tests the pull request in a real browser, posts a QA report, and sends failed work back to the developer.',
  },
];

const NEXT_ROLES = [
  {
    Icon: Receipt,
    title: 'Accounts executive',
    text: 'For your finance team: collects bills, matches bank entries and follows up on payments.',
    badge: 'COMING NEXT',
  },
  {
    Icon: Palette,
    title: 'Product designer',
    text: 'Turns tickets into Figma frames.',
    badge: 'PLANNED',
  },
];

export function Roles({ signedIn }: { signedIn: boolean }) {
  return (
    <section
      id="roles"
      data-track-view="roles"
      className="scroll-mt-16 border-b border-gray-300 bg-white py-24"
    >
      <div className="mx-auto max-w-5xl px-4 sm:px-6">
        <Reveal className="mx-auto mb-14 max-w-2xl text-center">
          <span className="font-mono text-xs font-semibold tracking-widest text-gray-600 uppercase">
            Roles
          </span>
          <h2 className="mt-3 text-3xl font-bold tracking-tight text-balance sm:text-4xl">
            Engineering today. Finance next.
          </h2>
        </Reveal>

        <div className="grid gap-4 lg:grid-cols-[minmax(0,7fr)_minmax(0,5fr)]">
          <Reveal>
            <div className="bg-night-grid flex h-full flex-col justify-between rounded-2xl border border-black bg-black p-7 text-white sm:p-8">
              <div>
                <div className="flex items-center justify-between">
                  <span className="flex size-10 items-center justify-center rounded-xl border border-white/15 bg-white/10">
                    <Code2 className="size-5" aria-hidden />
                  </span>
                  <span className="inline-flex items-center gap-1.5 rounded-full bg-white px-2.5 py-1 font-mono text-[10px] font-semibold text-black">
                    <LiveDot /> AVAILABLE NOW
                  </span>
                </div>
                <h3 className="mt-6 text-2xl font-bold tracking-tight">Nova · Frontend engineer</h3>
                <p className="mt-2 max-w-md text-sm leading-relaxed text-white/70">
                  Builds and fixes pages in React, Next.js, Vue, Angular, Svelte and more. Reads
                  Figma, opens pull requests on GitHub or Bitbucket, answers reviews, and posts
                  screenshots as proof.
                </p>
                <ul className="mt-5 grid gap-2 text-sm sm:grid-cols-2">
                  {[
                    'Jira tickets, start to finish',
                    'Answers code questions in chat',
                    'Follows your lint and tests',
                    'Screenshots on every ticket',
                  ].map((t) => (
                    <li key={t} className="flex items-center gap-2 text-white/85">
                      <ShieldCheck className="size-3.5 shrink-0" aria-hidden />
                      {t}
                    </li>
                  ))}
                </ul>
              </div>
              <Link
                href={signedIn ? '/employees' : '#waitlist'}
                data-track="cta_click"
                data-track-location="roles_frontend"
                data-track-label={signedIn ? 'open_employees' : 'join_beta'}
                className="group mt-8 inline-flex w-fit items-center gap-2 rounded-full bg-white px-5 py-2.5 text-sm font-semibold text-black transition-colors hover:bg-gray-100"
              >
                {signedIn ? 'Open your AI employees' : 'Join the beta'}
                <ArrowRight
                  className="size-4 transition-transform group-hover:translate-x-0.5"
                  aria-hidden
                />
              </Link>
            </div>
          </Reveal>

          <div className="grid gap-4">
            {AVAILABLE_ROLES.map((r, i) => (
              <Reveal key={r.key} delay={80 + i * 60}>
                <div className="flex h-full flex-col gap-4 rounded-2xl border border-black bg-white p-6">
                  <div className="flex items-start gap-4">
                    <span className="flex size-9 shrink-0 items-center justify-center rounded-lg bg-black text-white">
                      <r.Icon className="size-4" aria-hidden />
                    </span>
                    <div className="min-w-0 flex-1">
                      <div className="flex items-center justify-between gap-2">
                        <h3 className="text-base font-semibold">{r.title}</h3>
                        <span className="inline-flex shrink-0 items-center gap-1.5 rounded-full bg-black px-2 py-0.5 font-mono text-[9px] font-semibold text-white">
                          <LiveDot size="size-1.5" /> AVAILABLE NOW
                        </span>
                      </div>
                      <p className="mt-1 text-sm text-gray-600">{r.text}</p>
                    </div>
                  </div>
                  <Link
                    href={signedIn ? '/employees' : '#waitlist'}
                    data-track="cta_click"
                    data-track-location={`roles_${r.key}`}
                    data-track-label={signedIn ? 'open_employees' : 'join_beta'}
                    className="group inline-flex w-fit items-center gap-1.5 text-sm font-semibold text-black"
                  >
                    {signedIn ? 'Open your AI employees' : 'Join the beta'}
                    <ArrowRight
                      className="size-4 transition-transform group-hover:translate-x-0.5"
                      aria-hidden
                    />
                  </Link>
                </div>
              </Reveal>
            ))}
            {NEXT_ROLES.map((r, i) => (
              <Reveal key={r.title} delay={200 + i * 60}>
                <div className="flex h-full items-start gap-4 rounded-2xl border border-gray-300 bg-white p-5 transition-colors hover:border-gray-600">
                  <span className="flex size-9 shrink-0 items-center justify-center rounded-lg bg-gray-100">
                    <r.Icon className="size-4" aria-hidden />
                  </span>
                  <div className="min-w-0 flex-1">
                    <div className="flex items-center justify-between gap-2">
                      <h3 className="text-sm font-semibold">{r.title}</h3>
                      <span className="shrink-0 rounded-full border border-gray-300 px-2 py-0.5 font-mono text-[9px] font-semibold text-gray-600">
                        {r.badge}
                      </span>
                    </div>
                    <p className="mt-1 text-sm text-gray-600">{r.text}</p>
                  </div>
                </div>
              </Reveal>
            ))}
          </div>
        </div>
      </div>
    </section>
  );
}

export function ClosingCta({ signedIn }: { signedIn: boolean }) {
  return (
    <section data-track-view="closing" className="border-b border-gray-300 bg-[#fafafa] py-24">
      <div className="mx-auto max-w-5xl px-4 sm:px-6">
        <Reveal>
          <div className="bg-night-grid rounded-3xl border border-black bg-black p-10 text-center text-white sm:p-16">
            <h2 className="mx-auto max-w-2xl text-3xl font-bold tracking-tight text-balance sm:text-5xl">
              Ready to hire your first AI employee?
            </h2>
            <p className="mx-auto mt-4 max-w-xl text-sm leading-relaxed text-white/60 sm:text-base">
              Connect Jira and your repository, give Nova its accounts, and assign the first ticket.
              It takes minutes, not a hiring cycle.
            </p>
            <div className="mt-8 flex flex-wrap items-center justify-center gap-3">
              <Link
                href={signedIn ? '/overview' : '/sign-in'}
                data-track="cta_click"
                data-track-location="closing"
                data-track-label={signedIn ? 'open_dashboard' : 'get_started'}
                className="group inline-flex items-center gap-2 rounded-full bg-white px-6 py-3 text-sm font-semibold text-black transition-colors hover:bg-gray-100"
              >
                {signedIn ? 'Open dashboard' : 'Get started'}
                <ArrowRight
                  className="size-4 transition-transform group-hover:translate-x-0.5"
                  aria-hidden
                />
              </Link>
              <a
                href="#how-it-works"
                data-track="cta_click"
                data-track-location="closing"
                data-track-label="watch_nova"
                className="inline-flex items-center gap-2 rounded-full border border-white/20 px-6 py-3 text-sm font-semibold text-white transition-colors hover:border-white/50"
              >
                Watch Nova work
              </a>
            </div>
          </div>
        </Reveal>
      </div>
    </section>
  );
}

const FOOTER_LINK = 'text-left text-sm text-gray-600 transition-colors hover:text-black';

function FooterColumn({ title, children }: { title: string; children: ReactNode }) {
  return (
    <div>
      <h2 className="font-mono text-[11px] font-medium uppercase tracking-wider text-gray-600">
        {title}
      </h2>
      <ul className="mt-4 space-y-3">{children}</ul>
    </div>
  );
}

export function Footer() {
  return (
    <footer className="border-t border-gray-300 bg-white">
      <div className="mx-auto max-w-5xl px-4 pb-8 pt-14 sm:px-6">
        <div className="grid grid-cols-3 gap-x-6 gap-y-10 lg:grid-cols-[1.6fr_1fr_1fr_1fr]">
          <div className="col-span-3 max-w-xs lg:col-span-1">
            <Logo />
            <p className="mt-4 text-sm leading-relaxed text-gray-600">
              AI employees that work inside your team: in Jira, GitHub, Gmail and Google Chat.
            </p>
            <Link
              href="/#waitlist"
              className="mt-5 inline-flex items-center rounded-full border border-gray-300 px-4 py-1.5 text-sm font-medium text-black transition-colors hover:border-black"
            >
              Join the beta
            </Link>
          </div>
          <nav aria-label="Product">
            <FooterColumn title="Product">
              <li>
                <Link href="/#tools" className={FOOTER_LINK}>
                  Your tools
                </Link>
              </li>
              <li>
                <Link href="/#how-it-works" className={FOOTER_LINK}>
                  How it works
                </Link>
              </li>
              <li>
                <Link href="/#guardrails" className={FOOTER_LINK}>
                  Guardrails
                </Link>
              </li>
              <li>
                <Link href="/#roles" className={FOOTER_LINK}>
                  Roles
                </Link>
              </li>
              <li>
                <Link href="/pricing" className={FOOTER_LINK}>
                  Pricing
                </Link>
              </li>
            </FooterColumn>
          </nav>
          <nav aria-label="Company">
            <FooterColumn title="Company">
              {!LANDING_ONLY && (
                <li>
                  <Link href="/sign-in" className={FOOTER_LINK}>
                    Sign in
                  </Link>
                </li>
              )}
              <li>
                <a href={`mailto:${CONTACT_EMAIL}`} className={FOOTER_LINK}>
                  Contact
                </a>
              </li>
            </FooterColumn>
          </nav>
          <nav aria-label="Legal">
            <FooterColumn title="Legal">
              <li>
                <Link href="/terms" className={FOOTER_LINK}>
                  Terms
                </Link>
              </li>
              <li>
                <Link href="/privacy" className={FOOTER_LINK}>
                  Privacy
                </Link>
              </li>
              <li className="empty:hidden">
                <CookieSettingsLink className={FOOTER_LINK} label="Cookie settings" />
              </li>
            </FooterColumn>
          </nav>
        </div>
        <div className="mt-12 flex flex-col gap-2 border-t border-gray-300 pt-6 text-xs text-gray-600 sm:flex-row sm:items-center sm:justify-between">
          <p>
            © {new Date().getFullYear()} {BRAND}. All rights reserved.
          </p>
          <p className="font-mono">Private beta</p>
        </div>
      </div>
    </footer>
  );
}
