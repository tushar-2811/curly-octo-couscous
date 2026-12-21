import Link from 'next/link';
import type { ReactNode } from 'react';
import { Logo } from '@/components/landing/icons';

/** Sign-in and first-run setup: centered, with the logo and a link back to the home page. */
export default function AuthLayout({ children }: { children: ReactNode }) {
  return (
    <main className="flex min-h-screen items-start justify-center px-4 py-16 sm:items-center sm:py-0">
      <div className="w-full max-w-sm">
        <div className="mb-8 flex items-center justify-between gap-4">
          <Link href="/" aria-label="Ontenure home" className="rounded-md">
            <Logo />
          </Link>
          <Link
            href="/"
            className="inline-flex items-center gap-1.5 text-sm text-gray-600 transition-colors hover:text-black"
          >
            <span aria-hidden>←</span> Back to home
          </Link>
        </div>
        {children}
      </div>
    </main>
  );
}
