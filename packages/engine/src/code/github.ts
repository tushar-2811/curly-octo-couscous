import {
  CodeHostError,
  namesTicket,
  type CodeHostAccount,
  type CodeHostClient,
  type NewPullRequest,
  type OpenPullRequest,
  type PullRequest,
  type PullRequestComment,
  type PullRequestState,
  type RepoAccess,
  type RepoInfo,
  type RootFiles,
} from './types';

/**
 * GitHub as a code host, with a personal access token: fine-grained (Contents and Pull requests
 * read and write, Metadata read) or classic (the repo scope). For an organization that uses
 * single sign-on, the token must be authorized for it.
 */

const API = 'https://api.github.com';
const NAME = /^[A-Za-z0-9_.-]{1,100}$/;

export class GitHubClient implements CodeHostClient {
  readonly host = 'github';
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

  async findPullRequest(owner: string, repo: string, source: string) {
    const head = encodeURIComponent(`${owner}:${source}`);
    const list = await this.get<GitHubPr[]>(
      `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/pulls?head=${head}&state=open&per_page=1`,
    );
    const pr = list?.[0];
    return pr ? { id: String(pr.number), url: pr.html_url } : null;
  }

  async ticketPullRequests(owner: string, repo: string, key: string): Promise<OpenPullRequest[]> {
    const list = await this.get<GitHubPr[]>(
      `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/pulls?state=open&sort=updated&direction=desc&per_page=50`,
    );
    return (list ?? [])
      .filter((pr) => namesTicket(pr.title ?? '', key) || namesTicket(pr.head?.ref ?? '', key))
      .filter((pr) => pr.head?.ref && pr.base?.ref)
      .map((pr) => ({
        id: String(pr.number),
        url: pr.html_url,
        title: pr.title ?? '',
        branch: pr.head!.ref!,
        base: pr.base!.ref!,
        author: pr.user?.login ?? null,
      }));
  }

  async openPullRequest(owner: string, repo: string, pr: NewPullRequest): Promise<PullRequest> {
    const created = await this.get<GitHubPr>(
      `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/pulls`,
      {
        title: pr.title.slice(0, 255),
        body: pr.description,
        head: pr.source,
        base: pr.destination,
      },
    );
    if (!created) throw new CodeHostError('not_found', `GitHub has no repository ${owner}/${repo}`);
    return { id: String(created.number), url: created.html_url };
  }

  async updatePullRequest(
    owner: string,
    repo: string,
    id: string,
    pr: { title: string; description: string },
  ): Promise<void> {
    if (!/^\d+$/.test(id)) return;
    await this.get(
      `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/pulls/${id}`,
      { title: pr.title.slice(0, 255), body: pr.description },
      'PATCH',
    );
  }

  /**
   * The owner's repositories this token can open, private ones included (a fine-grained token
   * only lists the repositories it was given), most recently pushed first.
   */
  async listRepos(owner: string, limit: number): Promise<RepoInfo[]> {
    if (!NAME.test(owner)) return [];
    type Repo = {
      name: string;
      owner?: { login?: string };
      default_branch?: string;
      pushed_at?: string;
      description?: string | null;
      archived?: boolean;
    };
    const out: RepoInfo[] = [];
    for (let page = 1; out.length < limit && page <= 10; page++) {
      const list = await this.get<Repo[]>(
        `/user/repos?per_page=100&sort=pushed&affiliation=owner,collaborator,organization_member&page=${page}`,
      );
      if (!Array.isArray(list) || list.length === 0) break;
      for (const r of list) {
        if (r.archived || r.owner?.login?.toLowerCase() !== owner.toLowerCase()) continue;
        out.push({
          name: r.name,
          mainBranch: r.default_branch ?? null,
          updatedAt: r.pushed_at ?? null,
          description: r.description ?? null,
        });
      }
      if (list.length < 100) break;
    }
    return out.slice(0, limit);
  }

  async listBranches(owner: string, repo: string, limit: number): Promise<string[]> {
    if (!NAME.test(repo)) return [];
    const list = await this.get<{ name: string }[]>(
      `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/branches?per_page=${Math.min(100, limit)}`,
    );
    return (list ?? []).map((b) => b.name).slice(0, limit);
  }

  async rootFiles(owner: string, repo: string, branch: string): Promise<RootFiles> {
    if (!NAME.test(repo)) return { files: [], packageJson: null };
    const base = `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/contents`;
    const ref = `?ref=${encodeURIComponent(branch)}`;
    const listing = await this.get<{ name: string }[]>(`${base}${ref}`);
    const files = Array.isArray(listing) ? listing.map((f) => f.name) : [];
    let packageJson: string | null = null;
    if (files.includes('package.json')) {
      const file = await this.get<{ content?: string; encoding?: string }>(
        `${base}/package.json${ref}`,
      );
      if (file?.content && file.encoding === 'base64') {
        packageJson = Buffer.from(file.content, 'base64').toString('utf8');
      }
    }
    return { files, packageJson };
  }

  async pullRequestState(
    owner: string,
    repo: string,
    id: string,
  ): Promise<PullRequestState | null> {
    if (!NAME.test(repo) || !/^\d+$/.test(id)) return null;
    const pr = await this.get<{ state?: string; merged?: boolean; merged_at?: string | null }>(
      `${repoPath(owner, repo)}/pulls/${id}`,
    );
    if (!pr) return null;
    if (pr.merged || pr.merged_at) return 'merged';
    return pr.state === 'open' ? 'open' : 'closed';
  }

  async pullRequestComments(
    owner: string,
    repo: string,
    id: string,
    since: Date,
  ): Promise<PullRequestComment[]> {
    if (!NAME.test(repo) || !/^\d+$/.test(id)) return [];
    const base = repoPath(owner, repo);
    const after = encodeURIComponent(since.toISOString());
    const [general, inline, reviews] = await Promise.all([
      this.get<GitHubComment[]>(`${base}/issues/${id}/comments?since=${after}&per_page=100`),
      this.get<GitHubComment[]>(`${base}/pulls/${id}/comments?since=${after}&per_page=100`),
      this.get<GitHubReview[]>(`${base}/pulls/${id}/reviews?per_page=100`),
    ]);
    const out: PullRequestComment[] = [];
    for (const c of general ?? []) out.push(fromComment(`c${c.id}`, c, null, null));
    for (const c of inline ?? [])
      out.push(fromComment(`l${c.id}`, c, c.path ?? null, c.line ?? c.original_line ?? null));
    for (const r of reviews ?? []) {
      const at = r.submitted_at ?? '';
      if (!at || new Date(at) <= since || r.state === 'PENDING') continue;
      // A bare approval or a review whose words are all on lines (listed above) adds nothing.
      if (!r.body?.trim() && r.state !== 'CHANGES_REQUESTED') continue;
      out.push({
        ...fromComment(`r${r.id}`, { ...r, body: r.body ?? '', created_at: at }, null, null),
        review: r.state === 'CHANGES_REQUESTED' ? 'changes_requested' : r.state.toLowerCase(),
      });
    }
    return out
      .filter((c) => new Date(c.createdAt) > since)
      .sort((a, b) => a.createdAt.localeCompare(b.createdAt));
  }

  async commentOnPullRequest(owner: string, repo: string, id: string, body: string) {
    if (!NAME.test(repo) || !/^\d+$/.test(id)) {
      throw new CodeHostError('bad_request', 'Not a GitHub pull request');
    }
    const r = await this.get(`${repoPath(owner, repo)}/issues/${id}/comments`, {
      body: body.slice(0, 60_000),
    });
    if (r === null) throw new CodeHostError('not_found', `GitHub has no pull request ${id}`);
  }

  /** Null on 404 (missing, or not visible to this account). With a body, a POST (or PATCH). */
  private async get<T = unknown>(
    path: string,
    body?: unknown,
    method: 'POST' | 'PATCH' = 'POST',
  ): Promise<T | null> {
    let res: Response;
    try {
      res = await (this.options.fetch ?? fetch)(`${API}${path}`, {
        method: body === undefined ? 'GET' : method,
        headers: {
          authorization: `Bearer ${this.token}`,
          accept: 'application/vnd.github+json',
          'x-github-api-version': '2022-11-28',
          'user-agent': 'ai-workforce',
          ...(body === undefined ? {} : { 'content-type': 'application/json' }),
        },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        signal: AbortSignal.timeout(
          this.options.timeoutMs ?? (body === undefined ? 10_000 : 30_000),
        ),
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
      if (s === 401) {
        throw new CodeHostError(
          'auth',
          'GitHub did not accept this token (expired, revoked or mistyped)',
          s,
        );
      }
      if (s === 403 && res.headers.get('x-ratelimit-remaining') === '0') {
        throw new CodeHostError('rate_limited', 'GitHub rate limit reached', s);
      }
      // An organization with single sign-on: the token must be authorized for it.
      const sso = res.headers.get('x-github-sso');
      if (s === 403 && sso) {
        const url = /url=(\S+)/.exec(sso)?.[1];
        throw new CodeHostError(
          'forbidden',
          `The organization uses single sign-on: authorize this token for it (on GitHub, Settings, Personal access tokens, Configure SSO)${url ? `: ${url}` : ''}`,
          s,
        );
      }
      if (s === 403 && /not accessible by (personal access|integration)/i.test(detail)) {
        throw new CodeHostError(
          'forbidden',
          'The token is missing a permission: give it read and write access to Contents and Pull requests (and read access to Metadata), or use a classic token with the repo scope',
          s,
        );
      }
      if (s === 403) throw new CodeHostError('forbidden', `GitHub refused access: ${detail}`, s);
      if (s === 429) throw new CodeHostError('rate_limited', 'GitHub rate limit reached', s);
      if (s >= 500) throw new CodeHostError('unavailable', `GitHub error ${s}`, s);
      throw new CodeHostError('bad_request', `GitHub rejected the request: ${detail}`, s);
    }
    const text = await res.text();
    try {
      return JSON.parse(text) as T;
    } catch {
      return text as T;
    }
  }
}

interface GitHubPr {
  number: number;
  html_url: string;
  title?: string;
  head?: { ref?: string };
  base?: { ref?: string };
  user?: { login?: string } | null;
}

interface GitHubComment {
  id: number;
  user?: { id?: number; login?: string; type?: string } | null;
  body?: string | null;
  created_at: string;
  path?: string;
  line?: number | null;
  original_line?: number | null;
}

interface GitHubReview {
  id: number;
  user?: { id?: number; login?: string; type?: string } | null;
  body?: string | null;
  state: string;
  submitted_at?: string;
}

const repoPath = (owner: string, repo: string) =>
  `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}`;

function fromComment(
  id: string,
  c: Pick<GitHubComment, 'user' | 'body' | 'created_at'>,
  path: string | null,
  line: number | null,
): PullRequestComment {
  const login = c.user?.login ?? 'someone';
  return {
    id,
    authorId: String(c.user?.id ?? ''),
    author: login,
    mention: `@${login}`,
    body: c.body ?? '',
    path,
    line,
    review: null,
    createdAt: c.created_at,
    bot: c.user?.type === 'Bot' || login.endsWith('[bot]'),
  };
}
