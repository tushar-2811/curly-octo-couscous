import { randomBytes } from 'node:crypto';
import { Writable } from 'node:stream';
import { createDb, createMigrator } from '@aiw/db';
import { createLogger } from '@aiw/logger';
import { SecretBox } from '@aiw/platform';
import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildApp } from './app';
import type { GoogleIdClaims, GoogleOAuth } from './google-oauth';
import { SIGN_IN_COOKIE } from './routes/auth';
import { SESSION_COOKIE, SessionCodec } from './session';

const url = process.env.TEST_DATABASE_URL;

/** A fake Google for sign-in: the code names the account; remembers what was asked. */
class FakeGoogle implements GoogleOAuth {
  accounts = new Map<string, Omit<GoogleIdClaims, 'nonce'>>();
  lastNonce = '';
  lastParams: Parameters<GoogleOAuth['authorizationUrl']>[0] | null = null;
  authorizationUrl(p: Parameters<GoogleOAuth['authorizationUrl']>[0]): string {
    this.lastNonce = p.nonce;
    this.lastParams = p;
    const u = new URL('https://accounts.google.test/auth');
    u.searchParams.set('state', p.state);
    return u.toString();
  }
  async exchangeCode(code: string) {
    const account = this.accounts.get(code);
    if (!account) throw new Error('unknown code');
    return {
      idToken: JSON.stringify({ ...account, nonce: this.lastNonce }),
      accessToken: `access-${code}`,
      refreshToken: null,
      scopes: ['openid'],
    };
  }
  async verifyIdToken(idToken: string): Promise<GoogleIdClaims> {
    return JSON.parse(idToken) as GoogleIdClaims;
  }
  async userInfoSubject(): Promise<string> {
    throw new Error('not used at sign-in');
  }
  async revoke() {}
}

describe.skipIf(!url)('sign in with Google', () => {
  const logger = createLogger({
    service: 'web',
    level: 'debug',
    destination: new Writable({ write: (_c, _e, cb) => cb() }),
  });
  const db = createDb({ connectionString: url ?? 'postgres://unused', logger });
  const run = Date.now().toString(36);
  const google = new FakeGoogle();
  let app: FastifyInstance;

  beforeAll(async () => {
    const up = await createMigrator(db as never).migrateToLatest();
    if (up.error) throw up.error;
    app = await buildApp({
      logger,
      meta: { service: 'web', version: 't', env: 'test' },
      readinessChecks: {},
      auth: {
        db,
        codec: new SessionCodec('s'.repeat(32), 1),
        secureCookies: false,
        devLogin: false,
        beta: { inviteOnly: true },
        google: { oauth: google, secrets: new SecretBox(randomBytes(32).toString('base64')) },
      },
    });
  });
  afterAll(async () => {
    await app.close();
    await db.destroy();
  });

  async function start(next = '/tasks') {
    const res = await app.inject({
      url: `/v1/auth/google/start?next=${encodeURIComponent(next)}`,
    });
    expect(res.statusCode).toBe(302);
    const state = new URL(res.headers.location as string).searchParams.get('state')!;
    const flow = res.cookies.find((c) => c.name === SIGN_IN_COOKIE)!;
    expect(flow.httpOnly).toBe(true);
    return { state, cookie: `${SIGN_IN_COOKIE}=${flow.value}` };
  }

  it('says Google is available, and asks Google for identity only', async () => {
    const methods = await app.inject({ url: '/v1/auth/methods' });
    expect(methods.json()).toEqual({ dev_login: false, google: true });
    await start();
    expect(google.lastParams).toMatchObject({
      signIn: true,
      scopes: ['openid', 'email', 'profile'],
    });
  });

  it('signs a new person in, and sends them to set up (invite-only)', async () => {
    google.accounts.set('new', {
      sub: `g-${run}`,
      email: `Grace.${run}@example.com`,
      emailVerified: true,
      name: 'Grace',
      hostedDomain: 'example.com',
    });
    const { state, cookie } = await start();
    const res = await app.inject({
      url: `/v1/oauth/google/callback?state=${state}&code=new`,
      headers: { cookie },
    });
    expect(res.statusCode).toBe(302);
    expect(res.headers.location).toBe('/setup');
    const session = res.cookies.find((c) => c.name === SESSION_COOKIE);
    expect(session?.value).toBeTruthy();
    const me = await app.inject({
      url: '/v1/me',
      headers: { cookie: `${SESSION_COOKIE}=${session?.value}` },
    });
    expect(me.json()).toMatchObject({
      user: { email: `grace.${run}@example.com`, name: 'Grace' },
      member: null,
    });
    const org = await app.inject({
      method: 'POST',
      url: '/v1/orgs',
      headers: { cookie: `${SESSION_COOKIE}=${session?.value}` },
      payload: { name: 'Example', domain: 'example.com' },
    });
    expect(org.statusCode).toBe(403);
  });

  it('refuses a callback without its sign-in, unverified emails, and a cancelled choice', async () => {
    google.accounts.set('unverified', {
      sub: `u-${run}`,
      email: `u.${run}@example.com`,
      emailVerified: false,
      hostedDomain: null,
    });
    const a = await start();
    const unverified = await app.inject({
      url: `/v1/oauth/google/callback?state=${a.state}&code=unverified`,
      headers: { cookie: a.cookie },
    });
    expect(unverified.headers.location).toMatch(/^\/sign-in\?error=email_unverified/);

    const b = await start();
    const cancelled = await app.inject({
      url: `/v1/oauth/google/callback?state=${b.state}&error=access_denied`,
      headers: { cookie: b.cookie },
    });
    expect(cancelled.headers.location).toMatch(/^\/sign-in\?error=cancelled/);

    const c = await start();
    const wrongState = await app.inject({
      url: `/v1/oauth/google/callback?state=forged&code=new`,
      headers: { cookie: c.cookie },
    });
    // Not this sign-in: treated as an account link without a session, and refused.
    expect(wrongState.headers.location).toMatch(/link_error=session_mismatch/);
    expect(wrongState.cookies.find((x) => x.name === SESSION_COOKIE)?.value ?? '').toBe('');
  });

  it('only sends people to pages on this site afterwards', async () => {
    google.accounts.set('again', {
      sub: `g-${run}`,
      email: `grace.${run}@example.com`,
      emailVerified: true,
      hostedDomain: 'example.com',
    });
    const { state, cookie } = await start('//evil.example/x');
    const res = await app.inject({
      url: `/v1/oauth/google/callback?state=${state}&code=again`,
      headers: { cookie },
    });
    expect(res.headers.location).toBe('/setup');
  });
});
