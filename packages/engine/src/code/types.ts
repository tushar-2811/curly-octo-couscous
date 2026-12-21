/**
 * Code hosts (Bitbucket, GitHub): where an organization's repositories live. An AI employee
 * uses its own account on one: it is checked while it is connected during onboarding, code
 * questions and ticket work clone with it, and ticket work opens pull requests with it.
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

/** What every code host connector can do. */
export interface CodeHostClient {
  /** "bitbucket", "github". */
  readonly host: string;
  /** The account the credential belongs to. */
  me(): Promise<CodeHostAccount>;
  /** Whether the owner (workspace, organization or user) exists and can be seen. */
  ownerExists(owner: string): Promise<boolean>;
  /** What the account may do in each repository of the owner. */
  repoAccess(owner: string, repos: string[]): Promise<RepoAccess[]>;
  /** The open pull request from a branch, if there is one. */
  findPullRequest(owner: string, repo: string, source: string): Promise<PullRequest | null>;
  /** Open a pull request from `source` into `destination`. */
  openPullRequest(owner: string, repo: string, pr: NewPullRequest): Promise<PullRequest>;
  /** Replace an open pull request's title and description (work done again on its ticket). */
  updatePullRequest?(
    owner: string,
    repo: string,
    id: string,
    pr: { title: string; description: string },
  ): Promise<void>;
  /** Repositories of the owner this account can open, most recently changed first. */
  listRepos(owner: string, limit: number): Promise<RepoInfo[]>;
  /** A repository's branches, most recently changed first. */
  listBranches(owner: string, repo: string, limit: number): Promise<string[]>;
  /** The names at the repository's root and its package.json and pubspec, without cloning. */
  rootFiles(owner: string, repo: string, branch: string): Promise<RootFiles>;
  /**
   * Open pull requests for a ticket: its key in the title or the source branch ("PF-12"),
   * most recently updated first. QA tests the ticket's pull request, whoever opened it.
   */
  ticketPullRequests?(owner: string, repo: string, key: string): Promise<OpenPullRequest[]>;
  /** Whether a pull request is still open; null when it cannot be found. */
  pullRequestState(owner: string, repo: string, id: string): Promise<PullRequestState | null>;
  /**
   * People's comments on a pull request made after `since`: general comments, comments on
   * lines, and review summaries (bare approvals are left out). Oldest first.
   */
  pullRequestComments(
    owner: string,
    repo: string,
    id: string,
    since: Date,
  ): Promise<PullRequestComment[]>;
  /** Comment on a pull request (Markdown). */
  commentOnPullRequest(owner: string, repo: string, id: string, body: string): Promise<void>;
}

export type PullRequestState = 'open' | 'merged' | 'closed';

export interface PullRequestComment {
  /** Unique within the pull request, across kinds of comment. */
  id: string;
  authorId: string;
  author: string;
  /** How to @mention the author in a comment on this host. */
  mention: string;
  body: string;
  /** A comment on a line: the file and the line in the changed version. */
  path: string | null;
  line: number | null;
  /** "changes_requested" for a review asking for changes. */
  review: string | null;
  createdAt: string;
  /** Written by an app or bot (deploy previews, CI, coverage), not a person. */
  bot?: boolean;
}

export interface RepoInfo {
  /** The slug or name used in URLs: "pf-frontend". */
  name: string;
  mainBranch: string | null;
  updatedAt: string | null;
  description: string | null;
}

export interface RootFiles {
  files: string[];
  packageJson: string | null;
}

export interface NewPullRequest {
  title: string;
  /** Markdown. */
  description: string;
  source: string;
  destination: string;
}

export interface PullRequest {
  id: string;
  url: string;
}

/** An open pull request with its branches (for testing it). */
export interface OpenPullRequest extends PullRequest {
  title: string;
  branch: string;
  base: string;
  author: string | null;
}

/** Whether a pull request's title or branch names the ticket (PF-12, not PF-120). */
export function namesTicket(text: string, key: string): boolean {
  const k = key.replace(/[^A-Za-z0-9-]/g, '');
  return k.length > 0 && new RegExp(`(^|[^A-Za-z0-9])${k}($|[^0-9])`, 'i').test(text);
}
