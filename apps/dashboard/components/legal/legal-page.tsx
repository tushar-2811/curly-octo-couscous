import Link from 'next/link';
import type { ReactNode } from 'react';
import { LandingHeader } from '@/components/landing/header';
import { Footer } from '@/components/landing/sections';
import { LEGAL } from '@/lib/legal';

export interface LegalSection {
  id: string;
  title: string;
  body: ReactNode;
}

/**
 * The frame both legal pages share: the landing header and footer, a title, the date it last
 * changed, a table of contents and numbered sections.
 */
export function LegalPage({
  title,
  intro,
  sections,
  signedIn,
  other,
}: {
  title: string;
  intro: ReactNode;
  sections: LegalSection[];
  signedIn: boolean;
  other: { href: string; label: string };
}) {
  return (
    <div className="min-h-screen bg-white text-black">
      <LandingHeader signedIn={signedIn} />
      <main id="main" className="mx-auto max-w-3xl px-4 pt-32 pb-24 sm:px-6">
        <p className="font-mono text-xs font-semibold tracking-widest text-gray-600 uppercase">
          Legal
        </p>
        <h1 className="mt-3 text-3xl font-bold tracking-tight sm:text-4xl">{title}</h1>
        <p className="mt-3 text-sm text-gray-600">Last updated {LEGAL.lastUpdated}</p>
        <div className="mt-8 space-y-4 text-sm leading-relaxed sm:text-base">{intro}</div>

        <nav
          aria-label="Contents"
          className="mt-10 rounded-2xl border border-gray-300 bg-[#fafafa] p-6"
        >
          <p className="text-xs font-semibold tracking-widest text-gray-600 uppercase">Contents</p>
          <ol className="mt-3 text-sm sm:columns-2 sm:gap-8">
            {sections.map((s, i) => (
              <li key={s.id} className="mb-1.5 break-inside-avoid">
                <a href={`#${s.id}`} className="text-gray-600 hover:text-black">
                  {i + 1}. {s.title}
                </a>
              </li>
            ))}
          </ol>
        </nav>

        <div className="mt-12 space-y-12">
          {sections.map((s, i) => (
            <section key={s.id} id={s.id} className="scroll-mt-24">
              <h2 className="text-xl font-semibold tracking-tight">
                {i + 1}. {s.title}
              </h2>
              <div className="mt-4 space-y-4 text-sm leading-relaxed text-gray-800 sm:text-base [&_a]:underline [&_a]:underline-offset-2 [&_a:hover]:text-black [&_li]:pl-1 [&_ul]:list-disc [&_ul]:space-y-2 [&_ul]:pl-5">
                {s.body}
              </div>
            </section>
          ))}
        </div>

        <p className="mt-16 border-t border-gray-300 pt-6 text-sm text-gray-600">
          See also the{' '}
          <Link href={other.href} className="underline underline-offset-2 hover:text-black">
            {other.label}
          </Link>
          . Questions: <a href={`mailto:${LEGAL.contactEmail}`}>{LEGAL.contactEmail}</a>
        </p>
      </main>
      <Footer />
    </div>
  );
}
