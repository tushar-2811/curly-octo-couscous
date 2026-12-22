import type { Metadata } from 'next';
import { cookies } from 'next/headers';
import { LandingHeader } from '@/components/landing/header';
import { Hero } from '@/components/landing/hero';
import { BRAND } from '@/components/landing/icons';
import { Replay } from '@/components/landing/replay';
import { ClosingCta, Footer, Guardrails, Roles } from '@/components/landing/sections';
import { Tools } from '@/components/landing/tools';
import { Waitlist } from '@/components/landing/waitlist';
import { LANDING_ONLY } from '@/lib/site';

export const metadata: Metadata = {
  title: { absolute: `${BRAND} · AI employees that work inside your team` },
  description:
    'Hire AI employees that work inside your team. Engineering today: they take Jira tickets, open pull requests and answer reviews. Finance is next.',
};

/**
 * The public landing page. Signed-in visitors see "Open dashboard" instead of "Sign in";
 * the cookie is only a hint here, the dashboard itself checks the session. On the
 * website-only deployment nobody is signed in and there is no Sign in link.
 */
export default async function LandingPage() {
  const signedIn = !LANDING_ONLY && (await cookies()).has('aiw_session');
  return (
    <div className="min-h-screen bg-white text-black">
      <LandingHeader signedIn={signedIn} />
      <main id="main">
        <Hero signedIn={signedIn} />
        <Tools />
        <Replay />
        <Guardrails />
        <Roles signedIn={signedIn} />
        {signedIn ? <ClosingCta signedIn /> : <Waitlist />}
      </main>
      <Footer />
    </div>
  );
}
