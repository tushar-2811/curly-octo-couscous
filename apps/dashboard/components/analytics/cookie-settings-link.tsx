'use client';

import { analyticsConfigured } from '@/lib/analytics';
import { OPEN_COOKIE_SETTINGS } from './analytics';

/** Reopens the cookie banner so the visitor can change their choice. Hidden when analytics is off. */
export function CookieSettingsLink({
  className,
  label = 'cookie settings',
}: {
  className?: string;
  label?: string;
}) {
  if (!analyticsConfigured) return null;
  return (
    <button
      type="button"
      onClick={() => window.dispatchEvent(new Event(OPEN_COOKIE_SETTINGS))}
      className={className ?? 'underline underline-offset-2 hover:text-black'}
    >
      {label}
    </button>
  );
}
