import { CodeHostError, type CodeHostAccount, type CodeHostClient, type RepoAccess } from './types';

/**
 * Bitbucket Cloud as a code host, with an Atlassian API token (with Bitbucket scopes). The
 * REST API takes the Atlassian account email and the token (Basic auth); Git over HTTPS takes
 * the token as the password with the fixed user name GIT_USER.
 * https://support.atlassian.com/bitbucket-cloud/docs/using-api-tokens/
 */

const API = 'https://api.bitbucket.org/2.0';
/** Git over HTTPS: this user name with the API token as the password. */
export const BITBUCKET_GIT_USER = 'x-bitbucket-api-token-auth';
/** Scopes the API token needs: read the account, read and write code and pull requests. */
export const BITBUCKET_SCOPES = [
  'read:user:bitbucket',
  'read:repository:bitbucket',
  'write:repository:bitbucket',
  'read:pullrequest:bitbucket',
  'write:pullrequest:bitbucket',
];
const SLUG = /^[A-Za-z0-9_.-]{1,100}$/;

export class BitbucketClient implements CodeHostClient {
  readonly host = 'bitbucket';
  private auth: string;
  private readonly bearer: string;
  /** Basic (email + token) is tried first; Bearer (token alone) when Basic is refused. */
  private triedBearer = false;

  constructor(
    email: string,
    token: string,
    private readonly options: { timeoutMs?: number; fetch?: typeof fetch } = {},
  ) {
    this.auth = `Basic ${Buffer.from(`${email}:${token}`).toString('base64')}`;
    this.bearer = `Bearer ${token}`;
  }

  async me(): Promise<CodeHostAccount> {
    const u = await this.get<{
      account_id?: string;
      uuid?: string;
      display_name?: string;
      nickname?: string;
    }>('/user');
    if (!u) throw new CodeHostError('auth', 'Bitbucket did not return the account for this token');
    return {
      id: u.account_id ?? u.uuid ?? '',
      name: u.display_name ?? u.nickname ?? 'Bitbucket account',
      email: null,
    };
  }

  /** Whether the workspace exists and its repositories can be listed. */
  async ownerExists(workspace: string): Promise<boolean> {
    if (!SLUG.test(workspace)) return false;
    return (await this.get(`/repositories/${encodeURIComponent(workspace)}?pagelen=1`)) !== null;
  }

  async repoAccess(workspace: string, repos: string[]): Promise<RepoAccess[]> {
    const out: RepoAccess[] = [];
    for (const repo of repos) {
      if (!SLUG.test(repo)) {
        out.push({ repo, read: false, write: false });
        continue;
      }
      const path = `${encodeURIComponent(workspace)}/${encodeURIComponent(repo)}`;
      const read = (await this.get(`/repositories/${path}`)) !== null;
      let write = false;
      if (read) {
        // The account's own permission on it; unknown (not write) if it cannot be read.
        const q = encodeURIComponent(`repository.full_name="${workspace}/${repo}"`);
        const perms = await this.get<{ values?: { permission?: string }[] }>(
          `/user/permissions/repositories?q=${q}`,
        ).catch(() => null);
        const p = perms?.values?.[0]?.permission;
        write = p === 'write' || p === 'admin';
      }
      out.push({ repo, read, write });
    }
    return out;
  }

  /** Null on 404 (missing, or not visible to this account). */
  private async get<T = unknown>(path: string): Promise<T | null> {
    try {
      return await this.once<T>(path);
    } catch (err) {
      // A refused email + token: the token may still work alone (Bearer).
      if (err instanceof CodeHostError && err.code === 'auth' && !this.triedBearer) {
        this.triedBearer = true;
        const basic = this.auth;
        this.auth = this.bearer;
        try {
          return await this.once<T>(path);
        } catch (again) {
          this.auth = basic;
          throw again;
        }
      }
      throw err;
    }
  }

  private async once<T>(path: string): Promise<T | null> {
    let res: Response;
    try {
      res = await (this.options.fetch ?? fetch)(`${API}${path}`, {
        headers: { authorization: this.auth, accept: 'application/json' },
        signal: AbortSignal.timeout(this.options.timeoutMs ?? 10_000),
      });
    } catch (err) {
      if (err instanceof Error && (err.name === 'TimeoutError' || err.name === 'AbortError')) {
        throw new CodeHostError('timeout', 'Bitbucket did not answer in time');
      }
      throw new CodeHostError('unavailable', 'Could not reach Bitbucket');
    }
    if (res.status === 404) return null;
    if (!res.ok) {
      const detail = (await res.text().catch(() => '')).slice(0, 300);
      const s = res.status;
      if (s === 401) {
        throw new CodeHostError(
          'auth',
          'Bitbucket rejected the email and API token: use the email of the Atlassian account that created it, and an "API token with scopes" for Bitbucket',
          s,
        );
      }
      if (s === 403) {
        throw new CodeHostError(
          'forbidden',
          `Bitbucket refused access (check the token's scopes): ${detail}`,
          s,
        );
      }
      if (s === 429) throw new CodeHostError('rate_limited', 'Bitbucket rate limit reached', s);
      if (s >= 500) throw new CodeHostError('unavailable', `Bitbucket error ${s}`, s);
      throw new CodeHostError('bad_request', `Bitbucket rejected the request: ${detail}`, s);
    }
    return (await res.json()) as T;
  }
}
