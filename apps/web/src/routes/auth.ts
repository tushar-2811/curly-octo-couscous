import { createHash, randomBytes } from 'node:crypto';
import { claimMemberForEmail, memberForSubject, withTenant } from '@aiw/db';
import { recordAudit } from '@aiw/platform';
import { getMember, getOrganization } from '@aiw/workforce';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { z } from 'zod';
import { clearSessionCookie, requireSession, setSessionCookie, type AuthDeps } from '../auth';
import { memberDto, organizationDto } from '../dto';
import { AppError } from '../errors';
import type { SessionClaims } from '../session';

/** The sign-in in progress, between leaving for Google and coming back. */
export const SIGN_IN_COOKIE = 'aiw_sign_in';
const SIGN_IN_MINUTES = 10;
const SIGN_IN_SCOPES = ['openid', 'email', 'profile'] as const;

const sha256 = (value: string) => createHash('sha256').update(value).digest('base64url');
const random = () => randomBytes(32).toString('base64url');

/** Only same-site relative paths after sign-in. */
function safeNext(value: unknown): string {
  return typeof value === 'string' &&
    value.startsWith('/') &&
    !value.startsWith('//') &&
    !value.startsWith('/\\') &&
    value.length <= 500
    ? value
    : '/overview';
}

const googleStartQuery = z.object({ next: z.string().max(500).optional() });

const devLoginBody = z.object({
  email: z.email('Enter a valid email address').max(254),
  name: z.string().trim().min(1, 'Enter your name').max(120),
});

/**
 * Add org membership to the claims if the person has one. On first sign-in of someone an
 * admin added by email, attach this identity to that member (audited as member.joined).
 */
async function withMembership(
  deps: AuthDeps,
  claims: SessionClaims,
  requestId: string,
): Promise<SessionClaims> {
  let found = await memberForSubject(deps.db, claims.sub);
  if (!found) {
    const claimed = await claimMemberForEmail(deps.db, claims.sub, claims.email);
    if (claimed) {
      await withTenant(deps.db, claimed.org_id, (trx) =>
        recordAudit(
          trx,
          { orgId: claimed.org_id, actorMemberId: claimed.member_id, requestId },
          {
            action: 'member.joined',
            resourceType: 'member',
            resourceId: claimed.member_id,
            details: { email: claims.email },
          },
        ),
      );
      found = { ...claimed, status: 'active' };
    }
  }
  if (!found || found.status !== 'active') {
    const { mid: _m, oid: _o, ...rest } = claims;
    return rest;
  }
  return { ...claims, mid: found.member_id, oid: found.org_id };
}

export function registerAuthRoutes(
  app: FastifyInstance,
  deps: AuthDeps,
  options: { devLogin: boolean },
): void {
  app.get('/v1/auth/methods', () => ({
    dev_login: options.devLogin,
    google: Boolean(deps.google),
  }));

  /** Sign in with Google: leave for Google's account picker (identity only). */
  app.get(
    '/v1/auth/google/start',
    { config: { rateLimit: { max: 20, timeWindow: '1 minute' } } },
    async (request, reply) => {
      const fail = (code: string) => reply.redirect(`/sign-in?error=${code}`);
      if (!deps.google) {
        request.log.warn({ code: 'google_not_configured' }, 'google sign-in is not set up');
        return fail('google_not_configured');
      }
      const query = googleStartQuery.safeParse(request.query);
      const state = random();
      const nonce = random();
      const verifier = random();
      reply.setCookie(
        SIGN_IN_COOKIE,
        await deps.codec.signFlow(
          {
            state: sha256(state),
            nonce: sha256(nonce),
            verifier,
            next: safeNext(query.success ? query.data.next : undefined),
          },
          SIGN_IN_MINUTES,
        ),
        {
          path: '/',
          httpOnly: true,
          // Google sends the browser back with a top-level GET, which lax cookies survive.
          sameSite: 'lax',
          secure: deps.secureCookies,
          maxAge: SIGN_IN_MINUTES * 60,
        },
      );
      request.log.info({ method: 'google' }, 'sign-in started');
      return reply.redirect(
        deps.google.oauth.authorizationUrl({
          state,
          nonce,
          codeChallenge: sha256(verifier),
          scopes: SIGN_IN_SCOPES,
          signIn: true,
        }),
      );
    },
  );

  if (options.devLogin) {
    app.post(
      '/v1/auth/dev-login',
      { config: { rateLimit: { max: 20, timeWindow: '1 minute' } } },
      async (request, reply) => {
        const body = devLoginBody.parse(request.body);
        const email = body.email.toLowerCase();
        const claims = await withMembership(
          deps,
          { sub: `dev:${email}`, email, name: body.name },
          request.id,
        );
        await setSessionCookie(reply, deps, claims);
        if (claims.oid && claims.mid) {
          const { oid, mid } = claims;
          await withTenant(deps.db, oid, (trx) =>
            recordAudit(
              trx,
              { orgId: oid, actorMemberId: mid, requestId: request.id },
              {
                action: 'auth.signed_in',
                resourceType: 'member',
                resourceId: mid,
                details: { method: 'dev' },
              },
            ),
          );
        }
        request.log.info({ method: 'dev', org_id: claims.oid, member_id: claims.mid }, 'signed in');
        return { signed_in: true, has_organization: Boolean(claims.oid) };
      },
    );
  }

  app.post('/v1/auth/logout', async (request, reply) => {
    if (request.session) request.log.info({ member_id: request.session.mid }, 'signed out');
    clearSessionCookie(reply, deps.secureCookies);
    return reply.status(204).send();
  });

  /** Who am I? Also upgrades the cookie if the person has joined an org since sign-in. */
  app.get('/v1/me', async (request, reply) => {
    const session = requireSession(request);
    const claims = await withMembership(deps, session, request.id);
    if (claims.oid !== session.oid || claims.mid !== session.mid) {
      await setSessionCookie(reply, deps, claims);
    }
    const user = { email: claims.email, name: claims.name };
    if (!claims.oid || !claims.mid) return { user, member: null, organization: null };
    const { oid, mid } = claims;
    const { member, organization } = await withTenant(deps.db, oid, async (trx) => {
      const m = await getMember(trx, mid);
      return { member: m, organization: await getOrganization(trx, oid) };
    });
    if (member.status !== 'active') {
      throw new AppError(401, 'unauthenticated', 'Sign in required', 'Your access has changed.');
    }
    return { user, member: memberDto(member), organization: organizationDto(organization) };
  });
}

/**
 * Google sends sign-ins back to the same callback as account linking (one redirect URI to
 * register). Returns the sign-in flow when this callback belongs to one: the sign-in cookie
 * is present and its state matches.
 */
export async function signInFlowFor(
  request: FastifyRequest,
  deps: AuthDeps,
  state: string | undefined,
): Promise<Record<string, string> | undefined> {
  const token = request.cookies[SIGN_IN_COOKIE];
  if (!token || !state) return undefined;
  const flow = await deps.codec.verifyFlow(token);
  if (!flow || flow.state !== sha256(state)) return undefined;
  return flow;
}

/** Finish a Google sign-in: verify who it is, then set the session and go on. */
export async function finishGoogleSignIn(
  request: FastifyRequest,
  reply: FastifyReply,
  deps: AuthDeps,
  flow: Record<string, string>,
  q: { code?: string | undefined; error?: string | undefined },
) {
  reply.clearCookie(SIGN_IN_COOKIE, {
    path: '/',
    httpOnly: true,
    sameSite: 'lax',
    secure: deps.secureCookies,
  });
  const fail = (code: string, details: Record<string, unknown> = {}) => {
    request.log.warn({ method: 'google', code, ...details }, 'sign-in failed');
    return reply.redirect(`/sign-in?error=${code}&request_id=${request.id}`);
  };
  if (!deps.google) return fail('google_not_configured');
  if (q.error)
    return fail(q.error === 'access_denied' ? 'cancelled' : 'google_error', {
      google_error: q.error,
    });
  if (!q.code || !flow.verifier) return fail('google_error', { reason: 'no_code' });

  let claims;
  try {
    const tokens = await deps.google.oauth.exchangeCode(q.code, flow.verifier);
    claims = await deps.google.oauth.verifyIdToken(tokens.idToken);
  } catch (err) {
    request.log.error({ err, method: 'google' }, 'google sign-in exchange failed');
    return fail('google_error', { reason: 'exchange_failed' });
  }
  if (!claims.nonce || sha256(claims.nonce) !== flow.nonce) {
    return fail('google_error', { reason: 'nonce_mismatch' });
  }
  if (!claims.emailVerified) return fail('email_unverified');

  const email = claims.email.toLowerCase();
  const session = await withMembership(
    deps,
    { sub: `google:${claims.sub}`, email, name: claims.name ?? email },
    request.id,
  );
  await setSessionCookie(reply, deps, session);
  if (session.oid && session.mid) {
    const { oid, mid } = session;
    await withTenant(deps.db, oid, (trx) =>
      recordAudit(
        trx,
        { orgId: oid, actorMemberId: mid, requestId: request.id },
        {
          action: 'auth.signed_in',
          resourceType: 'member',
          resourceId: mid,
          details: { method: 'google' },
        },
      ),
    );
  }
  request.log.info({ method: 'google', org_id: session.oid, member_id: session.mid }, 'signed in');
  return reply.redirect(session.oid ? (flow.next ?? '/overview') : '/setup');
}
