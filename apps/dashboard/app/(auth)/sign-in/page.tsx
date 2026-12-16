import type { Metadata } from 'next';
import Link from 'next/link';
import { TrackOnMount } from '@/components/analytics/analytics';
import { redirect } from 'next/navigation';
import { FormAlert } from '@/components/form-alert';
import { RetryButton } from '@/components/retry-button';
import { ErrorState } from '@/components/ui/states';
import { apiFetch } from '@/lib/api';
import { ApiError } from '@/lib/api-error';
import type { Me } from '@/lib/types';
import { SignInForm } from './sign-in-form';

export const metadata: Metadata = { title: 'Sign in' };
export const dynamic = 'force-dynamic';

/** Only allow same-site relative paths as the post-sign-in destination. */
function safeNext(value: string | string[] | undefined): string {
  const next = Array.isArray(value) ? value[0] : value;
  return next && next !== '/' && next.startsWith('/') && !next.startsWith('//')
    ? next
    : '/overview';
}

/** What went wrong when Google sent the person back (codes from the API). */
const SIGN_IN_ERRORS: Record<string, { title: string; detail: string }> = {
  cancelled: { title: 'Sign-in was cancelled', detail: 'Choose an account to continue.' },
  email_unverified: {
    title: 'That Google account isn’t verified',
    detail: 'Verify the account’s email address with Google, then try again.',
  },
  google_not_configured: {
    title: 'Google sign-in isn’t set up',
    detail: 'Ask your administrator to add the Google OAuth client to the server settings.',
  },
  google_error: {
    title: 'Google sign-in didn’t work',
    detail: 'It may have taken too long. Try again.',
  },
};

function one(value: string | string[] | undefined): string | undefined {
  return Array.isArray(value) ? value[0] : value;
}

export default async function SignInPage({
  searchParams,
}: {
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  const params = await searchParams;
  const next = safeNext(params.next);
  const errorCode = one(params.error);
  const signInError = errorCode
    ? (SIGN_IN_ERRORS[errorCode] ?? SIGN_IN_ERRORS.google_error)
    : undefined;
  const requestId = one(params.request_id);

  let methods: { dev_login: boolean; google: boolean };
  try {
    methods = await apiFetch('/v1/auth/methods');
    // Already signed in? Skip the form.
    const me = await apiFetch<Me>('/v1/me').catch((err: unknown) => {
      if (err instanceof ApiError && err.status === 401) return null;
      throw err;
    });
    if (me) redirect(me.organization ? next : '/setup');
  } catch (err) {
    if (!(err instanceof ApiError)) throw err;
    return (
      <ErrorState
        title={err.title}
        description={err.detail ?? 'Sign-in is unavailable right now.'}
        requestId={err.requestId}
        action={<RetryButton />}
      />
    );
  }

  return (
    <>
      <h1 className="text-xl font-semibold tracking-tight">Sign in</h1>
      <p className="mt-1 text-sm text-gray-600">Manage your organization’s AI employees.</p>
      <div className="mt-8 space-y-6">
        {signInError && errorCode && (
          <TrackOnMount event="login_failed" params={{ error_code: errorCode.slice(0, 40) }} />
        )}
        {signInError && (
          <FormAlert
            title={signInError.title}
            detail={signInError.detail}
            requestId={requestId?.slice(0, 100)}
          />
        )}
        {methods.google ? (
          <a
            href={`/api/v1/auth/google/start?next=${encodeURIComponent(next)}`}
            data-track="login_start"
            data-track-method="google"
            className="flex h-9 w-full items-center justify-center rounded-md border border-black bg-black text-sm font-medium text-white hover:bg-gray-600"
          >
            Continue with Google
          </a>
        ) : (
          methods.dev_login && (
            <p className="text-xs text-gray-600">
              Google sign-in isn’t set up here: add the Google OAuth client to use it.
            </p>
          )
        )}
        {methods.dev_login && <SignInForm next={next} />}
        {!methods.google && !methods.dev_login && (
          <p className="text-sm text-gray-600">
            No sign-in method is available. Contact your administrator.
          </p>
        )}
        <p className="text-xs text-gray-600">
          Ontenure is in private beta. New companies need an invite:{' '}
          <Link href="/#waitlist" className="underline underline-offset-2 hover:text-black">
            request access
          </Link>
          .
        </p>
        <p className="text-xs text-gray-600">
          By signing in you agree to the{' '}
          <Link href="/terms" className="underline underline-offset-2 hover:text-black">
            Terms
          </Link>{' '}
          and{' '}
          <Link href="/privacy" className="underline underline-offset-2 hover:text-black">
            Privacy Policy
          </Link>
          .
        </p>
      </div>
    </>
  );
}
