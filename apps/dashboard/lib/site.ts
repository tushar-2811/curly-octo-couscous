/**
 * True on the website-only deployment (Vercel, before the full product is hosted): the
 * landing page, Terms, Privacy and the waitlist, with no sign-in and no app pages.
 * Set NEXT_PUBLIC_LANDING_ONLY=true at build time; it is read in the browser too.
 */
export const LANDING_ONLY = process.env.NEXT_PUBLIC_LANDING_ONLY === 'true';

/** Where people write to us about the product (forwarded by Cloudflare Email Routing). */
export const CONTACT_EMAIL = 'hello@ontenure.tech';
