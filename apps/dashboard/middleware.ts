import { NextResponse, type NextRequest } from 'next/server';
import { LANDING_ONLY } from '@/lib/site';

/**
 * Cheap first gate: no session cookie → go to sign-in, remembering where the person was
 * going. The cookie's validity is checked by the API on every request; this only avoids
 * rendering a page that is certain to redirect. On the website-only deployment
 * (LANDING_ONLY) there is no product behind the page, so sign-in and every app page go
 * back to the landing page.
 */
export function middleware(request: NextRequest) {
  if (LANDING_ONLY) {
    const home = request.nextUrl.clone();
    home.pathname = '/';
    home.search = '';
    return NextResponse.redirect(home);
  }
  if (request.nextUrl.pathname.startsWith('/sign-in')) return NextResponse.next();
  if (request.cookies.has('aiw_session')) return NextResponse.next();
  const url = request.nextUrl.clone();
  const next = request.nextUrl.pathname + request.nextUrl.search;
  url.pathname = '/sign-in';
  url.search = next && next !== '/' ? `?next=${encodeURIComponent(next)}` : '';
  return NextResponse.redirect(url);
}

export const config = {
  // Everything except the landing page (/), pricing, the legal pages, the API proxy, Next internals
  // and static files. Sign-in is matched only so the website-only deployment can hide it.
  matcher: ['/((?!terms$|privacy$|pricing$|api/|_next/|favicon.ico|.*\\..*).+)'],
};
