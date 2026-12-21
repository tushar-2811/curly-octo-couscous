'use client';

import { ArrowRight, Menu, X } from 'lucide-react';
import Link from 'next/link';
import { usePathname } from 'next/navigation';
import { useEffect, useState } from 'react';
import { LANDING_ONLY } from '@/lib/site';
import { BRAND, Logo } from './icons';

const SECTIONS = [
  { id: 'tools', label: 'Your tools' },
  { id: 'how-it-works', label: 'How it works' },
  { id: 'guardrails', label: 'Guardrails' },
  { id: 'roles', label: 'Roles' },
];

/** Fixed top bar: brand, section links that follow the scroll, and the way in. */
export function LandingHeader({ signedIn }: { signedIn: boolean }) {
  const [open, setOpen] = useState(false);
  // Section links point at the landing page from other pages (the legal pages).
  const pathname = usePathname();
  const base = pathname === '/' ? '' : '/';
  const onPricing = pathname === '/pricing';
  const [active, setActive] = useState('');
  const [scrolled, setScrolled] = useState(false);

  useEffect(() => {
    const onScroll = () => {
      setScrolled(window.scrollY > 8);
      const at = window.scrollY + 160;
      let current = '';
      for (const { id } of SECTIONS) {
        const el = document.getElementById(id);
        if (el && el.offsetTop <= at) current = id;
      }
      setActive(current);
    };
    onScroll();
    window.addEventListener('scroll', onScroll, { passive: true });
    return () => window.removeEventListener('scroll', onScroll);
  }, []);

  const primary = signedIn
    ? { href: '/overview', label: 'Open dashboard' }
    : { href: '/#waitlist', label: 'Join the beta' };

  return (
    <header
      className={`fixed inset-x-0 top-0 z-40 border-b bg-white/90 backdrop-blur-md transition-colors ${scrolled ? 'border-gray-300' : 'border-transparent'}`}
    >
      <div className="mx-auto flex h-16 max-w-5xl items-center justify-between gap-4 px-4 sm:px-6">
        <div className="flex shrink-0 items-center gap-3.5">
          <Link href="/" aria-label={`${BRAND} home`}>
            <Logo />
          </Link>
          <span className="hidden h-4 w-px bg-gray-300 sm:block" />
          <a
            href={`${base}#how-it-works`}
            className="hidden items-center gap-2 rounded-md border border-gray-300 bg-[#fafafa] px-2.5 py-1 hover:border-gray-600 sm:inline-flex"
          >
            <LiveDot />
            <span className="font-mono text-[11px] font-medium text-gray-600">Nova · live</span>
          </a>
        </div>

        <nav
          aria-label="Sections"
          className="hidden items-center gap-1 rounded-xl border border-gray-300 bg-[#fafafa] p-1 md:flex"
        >
          {SECTIONS.map((s) => (
            <a
              key={s.id}
              href={`${base}#${s.id}`}
              aria-current={active === s.id ? 'true' : undefined}
              className={`rounded-lg border px-3 py-1.5 text-xs font-medium transition-all ${
                active === s.id
                  ? 'border-gray-300 bg-white text-black shadow-xs'
                  : 'border-transparent text-gray-600 hover:text-black'
              }`}
            >
              {s.label}
            </a>
          ))}
          <Link
            href="/pricing"
            aria-current={onPricing ? 'page' : undefined}
            className={`rounded-lg border px-3 py-1.5 text-xs font-medium transition-all ${
              onPricing
                ? 'border-gray-300 bg-white text-black shadow-xs'
                : 'border-transparent text-gray-600 hover:text-black'
            }`}
          >
            Pricing
          </Link>
        </nav>

        <div className="flex shrink-0 items-center gap-2">
          {!signedIn && !LANDING_ONLY && (
            <Link
              href="/sign-in"
              className="hidden rounded-lg px-3 py-2 text-sm font-medium text-gray-600 hover:text-black sm:inline-flex"
            >
              Sign in
            </Link>
          )}
          <Link
            href={primary.href}
            data-track="cta_click"
            data-track-location="header"
            data-track-label={signedIn ? 'open_dashboard' : 'join_beta'}
            className="inline-flex items-center gap-1.5 rounded-lg bg-black px-3.5 py-2 text-xs font-medium text-white transition-colors hover:bg-gray-600 sm:px-4 sm:text-sm"
          >
            {primary.label}
            <ArrowRight className="size-3.5" aria-hidden />
          </Link>
          <button
            type="button"
            onClick={() => setOpen((v) => !v)}
            className="rounded-lg border border-gray-300 p-2 text-gray-600 hover:bg-[#fafafa] hover:text-black md:hidden"
            aria-label={open ? 'Close menu' : 'Open menu'}
            aria-expanded={open}
          >
            {open ? <X className="size-4" /> : <Menu className="size-4" />}
          </button>
        </div>
      </div>

      {open && (
        <div className="animate-rise space-y-1 border-t border-gray-300 bg-white px-4 py-4 md:hidden">
          {SECTIONS.map((s) => (
            <a
              key={s.id}
              href={`${base}#${s.id}`}
              onClick={() => setOpen(false)}
              className="block rounded-lg px-3 py-2 text-sm font-medium text-gray-600 hover:bg-[#fafafa] hover:text-black"
            >
              {s.label}
            </a>
          ))}
          <Link
            href="/pricing"
            onClick={() => setOpen(false)}
            aria-current={onPricing ? 'page' : undefined}
            className="block rounded-lg px-3 py-2 text-sm font-medium text-gray-600 hover:bg-[#fafafa] hover:text-black"
          >
            Pricing
          </Link>
          {!signedIn && !LANDING_ONLY && (
            <Link
              href="/sign-in"
              className="block rounded-lg px-3 py-2 text-sm font-medium text-gray-600 hover:bg-[#fafafa] hover:text-black"
            >
              Sign in
            </Link>
          )}
        </div>
      )}
    </header>
  );
}

/** The one green on the page: "this is running right now". */
export function LiveDot({ size = 'size-1.5' }: { size?: string }) {
  return (
    <span className={`relative flex ${size}`} aria-hidden>
      <span className="absolute inline-flex size-full animate-ping rounded-full bg-[#10B981] opacity-75 motion-reduce:hidden" />
      <span className={`relative inline-flex rounded-full bg-[#10B981] ${size}`} />
    </span>
  );
}
