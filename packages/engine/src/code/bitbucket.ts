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

  async findPullRequest(workspace: string, repo: string, source: string) {
    const q = encodeURIComponent(`source.branch.name="${source}" AND state="OPEN"`);
    const r = await this.get<{ values?: BitbucketPr[] }>(
      `${repoPath(workspace, repo)}/pullrequests?q=${q}&pagelen=1`,
    );
    const pr = r?.values?.[0];
    return pr ? toPullRequest(pr) : null;
  }

  async ticketPullRequests(
    workspace: string,
    repo: string,
    key: string,
  ): Promise<OpenPullRequest[]> {
    const r = await this.get<{ values?: BitbucketPr[] }>(
      `${repoPath(workspace, repo)}/pullrequests?state=OPEN&sort=-updated_on&pagelen=50`,
    );
    return (r?.values ?? [])
      .filter(
        (pr) => namesTicket(pr.title ?? '', key) || namesTicket(pr.source?.branch?.name ?? '', key),
      )
      .filter((pr) => pr.source?.branch?.name && pr.destination?.branch?.name)
      .map((pr) => ({
        ...toPullRequest(pr),
        title: pr.title ?? '',
        branch: pr.source!.branch!.name!,
        base: pr.destination!.branch!.name!,
        author: pr.author?.display_name ?? null,
      }));
  }

  async openPullRequest(workspace: string, repo: string, pr: NewPullRequest) {
    const created = await this.get<BitbucketPr>(`${repoPath(workspace, repo)}/pullrequests`, {
      method: 'POST',
      body: {
        title: pr.title.slice(0, 255),
        description: pr.description,
        source: { branch: { name: pr.source } },
        destination: { branch: { name: pr.destination } },
        close_source_branch: true,
      },
    });
    if (!created)
      throw new CodeHostError('not_found', `Bitbucket has no repository ${workspace}/${repo}`);
    return toPullRequest(created);
  }

  async updatePullRequest(
    workspace: string,
    repo: string,
    id: string,
    pr: { title: string; description: string },
  ): Promise<void> {
    if (!/^\d+$/.test(id)) return;
    await this.get(`${repoPath(workspace, repo)}/pullrequests/${id}`, {
      method: 'PUT',
      body: { title: pr.title.slice(0, 255), description: pr.description },
    });
  }

  async listRepos(workspace: string, limit: number): Promise<RepoInfo[]> {
    if (!SLUG.test(workspace)) return [];
    const out: RepoInfo[] = [];
    let path: string | null =
      `/repositories/${encodeURIComponent(workspace)}?role=member&pagelen=100&sort=-updated_on` +
      '&fields=next,values.slug,values.mainbranch.name,values.updated_on,values.description';
    while (path && out.length < limit) {
      const page: {
        next?: string;
        values?: {
          slug: string;
          mainbranch?: { name?: string } | null;
          updated_on?: string;
          description?: string;
        }[];
      } | null = await this.get(path);
      for (const r of page?.values ?? []) {
        out.push({
          name: r.slug,
          mainBranch: r.mainbranch?.name ?? null,
          updatedAt: r.updated_on ?? null,
          description: r.description || null,
        });
      }
      path = page?.next ? page.next.replace(API, '') : null;
    }
    return out.slice(0, limit);
  }

  async listBranches(workspace: string, repo: string, limit: number): Promise<string[]> {
    if (!SLUG.test(repo)) return [];
    const page = await this.get<{ values?: { name: string }[] }>(
      `${repoPath(workspace, repo)}/refs/branches?pagelen=${Math.min(100, limit)}&sort=-target.date&fields=values.name`,
    );
    return (page?.values ?? []).map((b) => b.name).slice(0, limit);
  }

  async rootFiles(workspace: string, repo: string, branch: string): Promise<RootFiles> {
    if (!SLUG.test(repo)) return { files: [], packageJson: null };
    const ref = encodeURIComponent(branch);
    const listing = await this.get<{ values?: { path: string }[] }>(
      `${repoPath(workspace, repo)}/src/${ref}/?pagelen=100&fields=values.path`,
    );
    const files = (listing?.values ?? []).map((v) => v.path);
    const pkg = files.includes('package.json')
      ? await this.get<unknown>(`${repoPath(workspace, repo)}/src/${ref}/package.json`)
      : null;
    return {
      files,
      packageJson: pkg === null ? null : typeof pkg === 'string' ? pkg : JSON.stringify(pkg),
    };
  }

  async pullRequestState(
    workspace: string,
    repo: string,
    id: string,
  ): Promise<PullRequestState | null> {
    if (!SLUG.test(repo) || !/^\d+$/.test(id)) return null;
    const pr = await this.get<{ state?: string }>(
      `${repoPath(workspace, repo)}/pullrequests/${id}?fields=state`,
    );
    if (!pr?.state) return null;
    return pr.state === 'OPEN' ? 'open' : pr.state === 'MERGED' ? 'merged' : 'closed';
  }

  async pullRequestComments(
    workspace: string,
    repo: string,
    id: string,
    since: Date,
  ): Promise<PullRequestComment[]> {
    if (!SLUG.test(repo) || !/^\d+$/.test(id)) return [];
    const page = await this.get<{
      values?: {
        id: number;
        content?: { raw?: string };
        user?: {
          account_id?: string;
          uuid?: string;
          display_name?: string;
          nickname?: string;
          type?: string;
        };
        inline?: { path?: string; to?: number | null; from?: number | null };
        created_on: string;
        deleted?: boolean;
        pending?: boolean;
      }[];
    }>(`${repoPath(workspace, repo)}/pullrequests/${id}/comments?pagelen=100&sort=-created_on`);
    // The newest hundred, filtered here: a filter on created_on varies with the API's moods.
    return (page?.values ?? [])
      .filter((c) => !c.deleted && !c.pending && new Date(c.created_on) > since)
      .map((c) => {
        const who = c.user?.display_name ?? c.user?.nickname ?? 'someone';
        return {
          id: `c${c.id}`,
          authorId: c.user?.account_id ?? c.user?.uuid ?? '',
          author: who,
          mention: c.user?.account_id ? `@{${c.user.account_id}}` : `@${who}`,
          body: c.content?.raw ?? '',
          path: c.inline?.path ?? null,
          line: c.inline?.to ?? c.inline?.from ?? null,
          review: null,
          createdAt: c.created_on,
          bot: c.user?.type === 'app_user' || /\[bot\]$/.test(c.user?.nickname ?? ''),
        };
      })
      .sort((a, b) => a.createdAt.localeCompare(b.createdAt));
  }

  async commentOnPullRequest(workspace: string, repo: string, id: string, body: string) {
    if (!SLUG.test(repo) || !/^\d+$/.test(id)) {
      throw new CodeHostError('bad_request', 'Not a Bitbucket pull request');
    }
    const r = await this.get(`${repoPath(workspace, repo)}/pullrequests/${id}/comments`, {
      method: 'POST',
      body: { content: { raw: body.slice(0, 60_000) } },
    });
    if (r === null) throw new CodeHostError('not_found', `Bitbucket has no pull request ${id}`);
  }

  /** Null on 404 (missing, or not visible to this account). */
  private async get<T = unknown>(path: string, write?: Write): Promise<T | null> {
    try {
      return await this.once<T>(path, write);
    } catch (err) {
      // A refused email + token: the token may still work alone (Bearer).
      if (err instanceof CodeHostError && err.code === 'auth' && !this.triedBearer) {
        this.triedBearer = true;
        const basic = this.auth;
        this.auth = this.bearer;
        try {
          return await this.once<T>(path, write);
        } catch (again) {
          this.auth = basic;
          throw again;
        }
      }
      throw err;
    }
  }

  private async once<T>(path: string, write?: Write): Promise<T | null> {
    let res: Response;
    try {
      res = await (this.options.fetch ?? fetch)(`${API}${path}`, {
        method: write?.method ?? 'GET',
        headers: {
          authorization: this.auth,
          accept: 'application/json',
          ...(write ? { 'content-type': 'application/json' } : {}),
        },
        ...(write ? { body: JSON.stringify(write.body) } : {}),
        signal: AbortSignal.timeout(this.options.timeoutMs ?? (write ? 30_000 : 10_000)),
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
    // JSON for API calls; raw text for file contents.
    const text = await res.text();
    try {
      return JSON.parse(text) as T;
    } catch {
      return text as T;
    }
  }
}

interface Write {
  method: 'POST' | 'PUT';
  body: unknown;
}

interface BitbucketPr {
  id: number;
  links?: { html?: { href?: string } };
  title?: string;
  source?: { branch?: { name?: string } };
  destination?: { branch?: { name?: string } };
  author?: { display_name?: string } | null;
}

const repoPath = (workspace: string, repo: string) =>
  `/repositories/${encodeURIComponent(workspace)}/${encodeURIComponent(repo)}`;

function toPullRequest(pr: BitbucketPr): PullRequest {
  return { id: String(pr.id), url: pr.links?.html?.href ?? '' };
}
