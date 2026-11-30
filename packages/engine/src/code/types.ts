/**
 * Code hosts (Bitbucket, GitHub): where an organization's repositories live. An AI employee
 * uses its own account on one. For now the engine checks an account while it is connected
 * during onboarding; code questions and ticket work are done by a coding agent working in a
 * checkout made with this account (later steps).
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
}
