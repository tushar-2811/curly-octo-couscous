import { createVerify, generateKeyPairSync } from 'node:crypto';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createLogger } from '@aiw/logger';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { GoogleApiError } from './errors';
import {
  parseServiceAccountKey,
  PubSubEvents,
  readServiceAccountKey,
  ServiceAccountTokens,
} from './pubsub';

const { privateKey, publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
const PEM = privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();
const KEY_JSON = JSON.stringify({
  type: 'service_account',
  project_id: 'ontenure-test',
  client_email: 'ontenure-events@ontenure-test.iam.gserviceaccount.com',
  private_key: PEM,
  token_uri: 'https://oauth2.googleapis.com/token',
});
const logger = createLogger({ service: 'test', level: 'silent' });
const SUB = 'projects/ontenure-test/subscriptions/chat-events-worker';

type Call = { url: string; init: RequestInit };

/** A fetch that answers from a list, in order, and records what it was asked. */
function fakeFetch(responses: Response[]): { fetch: typeof fetch; calls: Call[] } {
  const calls: Call[] = [];
  const fetchImpl = (async (url: string | URL, init: RequestInit = {}) => {
    calls.push({ url: String(url), init });
    const next = responses.shift();
    if (!next) throw new Error('no more responses');
    return next;
  }) as typeof fetch;
  return { fetch: fetchImpl, calls };
}

const json = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

describe('service account key', () => {
  let dir: string;
  beforeAll(async () => {
    dir = await mkdtemp(join(tmpdir(), 'sa-key-'));
  });
  afterAll(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  it('reads a service account key', async () => {
    const path = join(dir, 'key.json');
    await writeFile(path, KEY_JSON);
    const key = await readServiceAccountKey(path);
    expect(key.client_email).toBe('ontenure-events@ontenure-test.iam.gserviceaccount.com');
    expect(key.token_uri).toBe('https://oauth2.googleapis.com/token');
  });

  it('says plainly when the file is missing, without guessing', async () => {
    await expect(readServiceAccountKey(join(dir, 'nope.json'))).rejects.toThrow(
      /service account key not found at .*nope\.json/,
    );
  });

  it('refuses other JSON, such as the OAuth client file, and never echoes the contents', () => {
    expect(() => parseServiceAccountKey('{"web":{"client_secret":"shh"}}')).toThrow(
      'the key file is not a service account key',
    );
    expect(() => parseServiceAccountKey('not json')).toThrow('the key file is not JSON');
    try {
      parseServiceAccountKey(JSON.stringify({ type: 'service_account', client_email: 'a@b' }));
    } catch (err) {
      expect((err as Error).message).toBe('the key file has no private_key');
    }
  });
});

describe('ServiceAccountTokens', () => {
  const key = parseServiceAccountKey(KEY_JSON);

  it('signs a JWT for Pub/Sub that Google can check with the public key', () => {
    const tokens = new ServiceAccountTokens(key, fetch, undefined, () => 1_700_000_000_000);
    const [header, claims, signature] = tokens.assertion().split('.');
    const ok = createVerify('RSA-SHA256')
      .update(`${header}.${claims}`)
      .verify(publicKey, Buffer.from(signature!, 'base64url'));
    expect(ok).toBe(true);
    expect(JSON.parse(Buffer.from(claims!, 'base64url').toString())).toEqual({
      iss: 'ontenure-events@ontenure-test.iam.gserviceaccount.com',
      scope: 'https://www.googleapis.com/auth/pubsub',
      aud: 'https://oauth2.googleapis.com/token',
      iat: 1_700_000_000,
      exp: 1_700_003_600,
    });
  });

  it('asks Google once, keeps the token until shortly before it expires', async () => {
    let now = 0;
    const { fetch: f, calls } = fakeFetch([
      json(200, { access_token: 't1', expires_in: 3600 }),
      json(200, { access_token: 't2', expires_in: 3600 }),
    ]);
    const tokens = new ServiceAccountTokens(key, f, undefined, () => now);
    const [a, b] = await Promise.all([tokens.get(), tokens.get()]);
    expect([a, b]).toEqual(['t1', 't1']);
    expect(calls).toHaveLength(1);
    expect(String(calls[0]!.init.body)).toContain(
      'grant_type=urn%3Aietf%3Aparams%3Aoauth%3Agrant-type%3Ajwt-bearer',
    );
    now = 54 * 60_000;
    expect(await tokens.get()).toBe('t1');
    now = 56 * 60_000;
    expect(await tokens.get()).toBe('t2');
  });

  it('a deleted or disabled key is a setup problem, not worth retrying', async () => {
    const { fetch: f } = fakeFetch([
      json(400, { error: 'invalid_grant', error_description: 'Invalid JWT Signature.' }),
    ]);
    const err = await new ServiceAccountTokens(key, f).get().catch((e: unknown) => e);
    expect(err).toBeInstanceOf(GoogleApiError);
    expect((err as GoogleApiError).code).toBe('not_configured');
    expect((err as GoogleApiError).message).toContain('invalid_grant');
  });
});

describe('PubSubEvents', () => {
  /** Tokens that count how often they were asked for and thrown away. */
  function tokens() {
    const t = {
      n: 0,
      dropped: 0,
      get: async () => `tok${++t.n}`,
      invalidate: () => {
        t.dropped++;
      },
    };
    return t;
  }

  it('pulls with the service account token and acknowledges what was handled', async () => {
    const t = tokens();
    const { fetch: f, calls } = fakeFetch([
      json(200, {
        receivedMessages: [{ ackId: 'a1', message: { messageId: 'm1', data: 'e30=' } }],
      }),
      json(200, {}),
    ]);
    const events = new PubSubEvents(t, logger, f);
    const pulled = await events.pull(SUB, 20);
    expect(pulled.map((p) => p.ackId)).toEqual(['a1']);
    await events.ack(SUB, ['a1']);
    expect(calls.map((c) => c.url)).toEqual([
      `https://pubsub.googleapis.com/v1/${SUB}:pull`,
      `https://pubsub.googleapis.com/v1/${SUB}:acknowledge`,
    ]);
    expect((calls[0]!.init.headers as Record<string, string>).authorization).toBe('Bearer tok1');
    expect(JSON.parse(String(calls[1]!.init.body))).toEqual({ ackIds: ['a1'] });
  });

  it('an empty queue is an empty list, and nothing to acknowledge sends nothing', async () => {
    const { fetch: f, calls } = fakeFetch([json(200, {})]);
    const events = new PubSubEvents(tokens(), logger, f);
    expect(await events.pull(SUB, 20)).toEqual([]);
    await events.ack(SUB, []);
    expect(calls).toHaveLength(1);
  });

  it('signs in again once when the token is rejected', async () => {
    const t = tokens();
    const { fetch: f, calls } = fakeFetch([json(401, {}), json(200, { receivedMessages: [] })]);
    await new PubSubEvents(t, logger, f).pull(SUB, 20);
    expect(t.dropped).toBe(1);
    expect((calls[1]!.init.headers as Record<string, string>).authorization).toBe('Bearer tok2');
  });

  it('no permission on the subscription is reported as forbidden', async () => {
    const { fetch: f } = fakeFetch([
      json(403, { error: { status: 'PERMISSION_DENIED', message: 'User not authorized' } }),
    ]);
    const err = await new PubSubEvents(tokens(), logger, f).pull(SUB, 20).catch((e: unknown) => e);
    expect((err as GoogleApiError).code).toBe('forbidden');
    expect((err as GoogleApiError).message).toContain('PERMISSION_DENIED');
  });
});
