/**
 * GitHub, as the code host an AI employee uses (the "git_host" tool). For now it checks an
 * account while connecting it during onboarding: who the token belongs to, and which of the
 * organization's allowed repositories it can open. Code questions and ticket work are done
 * by a coding agent working in a checkout made with this account (later steps).
 */

export type CodeHostErrorCode =
  'auth' | 'forbidden' | 'not_found' | 'rate_limited' | 'timeout' | 'unavailable' | 'bad_request';

/** A failed code host call. `retryable` errors are worth trying again later. */
export class CodeHostError extends Error {
  readonly retryable: boolean;
  constructor(
    public readonly code: CodeHostErrorCode,
    message: string,
    public readonly status?: number,
  ) {
    super(message);
    this.name = 'CodeHostError';
    this.retryable = code === 'rate_limited' || code === 'timeout' || code === 'unavailable';
  }
}

export interface CodeHostAccount {
  id: string;
  /** The login, e.g. "nova-ai". */
  name: string;
  email: string | null;
}

export interface RepoAccess {
  repo: string;
  /** It can open the repository. */
  read: boolean;
  /** It can push branches (needed to open pull requests later). */
  write: boolean;
}

const API = 'https://api.github.com';
const NAME = /^[A-Za-z0-9_.-]{1,100}$/;

export class GitHubClient {
  constructor(
    private readonly token: string,
    private readonly options: { timeoutMs?: number; fetch?: typeof fetch } = {},
  ) {}

  /** The account the token belongs to. */
  async me(): Promise<CodeHostAccount> {
    const u = await this.get<{ id: number; login: string; email?: string | null }>('/user');
    if (!u) throw new CodeHostError('auth', 'GitHub did not return the account for this token');
    return { id: String(u.id), name: u.login, email: u.email ?? null };
  }

  /** Whether the owner (organization or user) exists and can be seen. */
  async ownerExists(owner: string): Promise<boolean> {
    if (!NAME.test(owner)) return false;
    return (await this.get(`/users/${encodeURIComponent(owner)}`)) !== null;
  }

  /** What the account may do in each repository of the owner. */
  async repoAccess(owner: string, repos: string[]): Promise<RepoAccess[]> {
    const out: RepoAccess[] = [];
    for (const repo of repos) {
      const r = NAME.test(repo)
        ? await this.get<{ permissions?: { pull?: boolean; push?: boolean } }>(
            `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}`,
          )
        : null;
      out.push({
        repo,
        read: Boolean(r && (r.permissions?.pull ?? true)),
        write: Boolean(r?.permissions?.push),
      });
    }
    return out;
  }

  /** Null on 404 (missing, or not visible to this account). */
  private async get<T = unknown>(path: string): Promise<T | null> {
    let res: Response;
    try {
      res = await (this.options.fetch ?? fetch)(`${API}${path}`, {
        headers: {
          authorization: `Bearer ${this.token}`,
          accept: 'application/vnd.github+json',
          'x-github-api-version': '2022-11-28',
          'user-agent': 'ai-workforce',
        },
        signal: AbortSignal.timeout(this.options.timeoutMs ?? 10_000),
      });
    } catch (err) {
      if (err instanceof Error && (err.name === 'TimeoutError' || err.name === 'AbortError')) {
        throw new CodeHostError('timeout', 'GitHub did not answer in time');
      }
      throw new CodeHostError('unavailable', 'Could not reach GitHub');
    }
    if (res.status === 404) return null;
    if (!res.ok) {
      const detail = (await res.text().catch(() => '')).slice(0, 300);
      const s = res.status;
      if (s === 401) throw new CodeHostError('auth', 'GitHub rejected the token', s);
      if (s === 403 && res.headers.get('x-ratelimit-remaining') === '0') {
        throw new CodeHostError('rate_limited', 'GitHub rate limit reached', s);
      }
      if (s === 403) throw new CodeHostError('forbidden', `GitHub refused access: ${detail}`, s);
      if (s === 429) throw new CodeHostError('rate_limited', 'GitHub rate limit reached', s);
      if (s >= 500) throw new CodeHostError('unavailable', `GitHub error ${s}`, s);
      throw new CodeHostError('bad_request', `GitHub rejected the request: ${detail}`, s);
    }
    return (await res.json()) as T;
  }
}
