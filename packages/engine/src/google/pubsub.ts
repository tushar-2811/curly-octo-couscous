import { createSign } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import type { Logger } from '@aiw/logger';
import { errorForStatus, GoogleApiError } from './errors';
import type { PulledMessage } from './workspace';

/**
 * Reading the Chat and Gmail event queue (Pub/Sub) as Ontenure's own service account,
 * not as any customer's AI employee. Every company's events arrive on one subscription;
 * each event names its own Chat subscription or mailbox, which says whose it is. So no
 * customer needs a permission on our Cloud project, and no employee's sign-in reads
 * another company's events.
 */

/** The fields we use from a service account's JSON key (IAM → Service accounts → Keys). */
export interface ServiceAccountKey {
  client_email: string;
  private_key: string;
  token_uri: string;
}

const PUBSUB_SCOPE = 'https://www.googleapis.com/auth/pubsub';
const DEFAULT_TOKEN_URI = 'https://oauth2.googleapis.com/token';
const PUBSUB = 'https://pubsub.googleapis.com/v1';

/**
 * Check a JSON key's text. Throws with a plain reason (never the key itself) when it is
 * not a service account key.
 */
export function parseServiceAccountKey(text: string): ServiceAccountKey {
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    throw new Error('the key file is not JSON');
  }
  const k = (raw ?? {}) as Record<string, unknown>;
  if (k.type !== 'service_account') throw new Error('the key file is not a service account key');
  if (typeof k.client_email !== 'string' || !k.client_email.includes('@'))
    throw new Error('the key file has no client_email');
  if (typeof k.private_key !== 'string' || !k.private_key.includes('PRIVATE KEY'))
    throw new Error('the key file has no private_key');
  return {
    client_email: k.client_email,
    private_key: k.private_key,
    token_uri: typeof k.token_uri === 'string' ? k.token_uri : DEFAULT_TOKEN_URI,
  };
}

/** Read and check the key file. Errors name the file, never its contents. */
export async function readServiceAccountKey(path: string): Promise<ServiceAccountKey> {
  let text: string;
  try {
    text = await readFile(path, 'utf8');
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    throw new Error(
      code === 'ENOENT'
        ? `service account key not found at ${path}`
        : `service account key at ${path} can't be read (${code ?? 'error'})`,
    );
  }
  try {
    return parseServiceAccountKey(text);
  } catch (err) {
    throw new Error(`service account key at ${path}: ${(err as Error).message}`);
  }
}

const b64url = (s: string | Buffer) => Buffer.from(s).toString('base64url');

/**
 * Access tokens for the service account (OAuth 2.0 JWT bearer grant), cached until five
 * minutes before they expire. One request at a time asks Google; the rest wait for it.
 */
export class ServiceAccountTokens {
  private cached: { token: string; expiresAt: number } | undefined;
  private pending: Promise<string> | undefined;

  constructor(
    private readonly key: ServiceAccountKey,
    private readonly fetchImpl: typeof fetch = fetch,
    private readonly scope = PUBSUB_SCOPE,
    private readonly now: () => number = Date.now,
  ) {}

  get email(): string {
    return this.key.client_email;
  }

  async get(): Promise<string> {
    if (this.cached && this.cached.expiresAt - 5 * 60_000 > this.now()) return this.cached.token;
    this.pending ??= this.fetchToken().finally(() => {
      this.pending = undefined;
    });
    return this.pending;
  }

  invalidate(): void {
    this.cached = undefined;
  }

  /** The signed assertion Google exchanges for an access token. */
  assertion(): string {
    const iat = Math.floor(this.now() / 1000);
    const header = b64url(JSON.stringify({ alg: 'RS256', typ: 'JWT' }));
    const claims = b64url(
      JSON.stringify({
        iss: this.key.client_email,
        scope: this.scope,
        aud: this.key.token_uri,
        iat,
        exp: iat + 3600,
      }),
    );
    const signature = createSign('RSA-SHA256')
      .update(`${header}.${claims}`)
      .sign(this.key.private_key);
    return `${header}.${claims}.${b64url(signature)}`;
  }

  private async fetchToken(): Promise<string> {
    let res: Response;
    try {
      res = await this.fetchImpl(this.key.token_uri, {
        method: 'POST',
        headers: { 'content-type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({
          grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer',
          assertion: this.assertion(),
        }).toString(),
        signal: AbortSignal.timeout(15_000),
      });
    } catch {
      throw new GoogleApiError('unavailable', 'service account sign-in: Google unreachable');
    }
    const text = await res.text().catch(() => '');
    if (!res.ok) {
      let detail = text.slice(0, 200);
      try {
        const j = JSON.parse(text) as { error?: string; error_description?: string };
        if (j.error) detail = `${j.error}${j.error_description ? `: ${j.error_description}` : ''}`;
      } catch {
        // Not JSON: keep the text.
      }
      // 400/401 here means the key was deleted or disabled: not fixed by trying again.
      throw res.status >= 500
        ? new GoogleApiError('unavailable', `service account sign-in: ${detail}`, res.status)
        : new GoogleApiError('not_configured', `service account sign-in: ${detail}`, res.status);
    }
    const body = JSON.parse(text) as { access_token?: string; expires_in?: number };
    if (!body.access_token)
      throw new GoogleApiError('unavailable', 'service account sign-in: no access token');
    this.cached = {
      token: body.access_token,
      expiresAt: this.now() + (body.expires_in ?? 3600) * 1000,
    };
    return body.access_token;
  }
}

/** Pull and acknowledge events on one Pub/Sub subscription as the service account. */
export class PubSubEvents {
  constructor(
    private readonly tokens: Pick<ServiceAccountTokens, 'get' | 'invalidate'>,
    private readonly logger: Logger,
    private readonly fetchImpl: typeof fetch = fetch,
  ) {}

  /** Wait for up to `max` events (Pub/Sub holds the call open briefly when there are none). */
  async pull(subscription: string, max: number): Promise<PulledMessage[]> {
    const out = await this.call<{ receivedMessages?: PulledMessage[] }>(
      `${PUBSUB}/${subscription}:pull`,
      { maxMessages: max },
      40_000,
    );
    return out.receivedMessages ?? [];
  }

  async ack(subscription: string, ackIds: string[]): Promise<void> {
    if (ackIds.length === 0) return;
    await this.call(`${PUBSUB}/${subscription}:acknowledge`, { ackIds }, 15_000);
  }

  /** One POST; a 401 drops the cached token and tries once more. */
  private async call<T>(url: string, body: unknown, timeoutMs: number): Promise<T> {
    for (let attempt = 0; attempt < 2; attempt++) {
      const token = await this.tokens.get();
      let res: Response;
      try {
        res = await this.fetchImpl(url, {
          method: 'POST',
          headers: {
            authorization: `Bearer ${token}`,
            accept: 'application/json',
            'content-type': 'application/json',
          },
          body: JSON.stringify(body),
          signal: AbortSignal.timeout(timeoutMs),
        });
      } catch (err) {
        const timeout =
          err instanceof Error && (err.name === 'TimeoutError' || err.name === 'AbortError');
        throw new GoogleApiError(
          timeout ? 'timeout' : 'unavailable',
          `Pub/Sub: ${timeout ? 'timed out' : 'unreachable'}`,
        );
      }
      if (res.status === 401 && attempt === 0) {
        this.logger.warn('pub/sub rejected the service account token; signing in again');
        this.tokens.invalidate();
        continue;
      }
      if (!res.ok) {
        const text = await res.text().catch(() => '');
        let detail = text.slice(0, 300);
        try {
          const j = JSON.parse(text) as { error?: { message?: string; status?: string } };
          if (j.error?.message) detail = `${j.error.status ?? res.status} ${j.error.message}`;
        } catch {
          // Not JSON: keep the text.
        }
        throw errorForStatus(res.status, detail, 'Pub/Sub');
      }
      return (res.status === 204 ? {} : await res.json()) as T;
    }
    throw new GoogleApiError('not_configured', 'Pub/Sub: service account token rejected twice');
  }
}
