/** API shapes used by the dashboard (mirrors apps/web/src/dto.ts). */

export interface Organization {
  id: string;
  name: string;
  slug: string;
  domain: string;
  status: 'active' | 'suspended';
  created_at: string;
}

export type PersonRole = 'admin' | 'security_admin' | 'manager' | 'member';

export interface Member {
  id: string;
  type: 'human' | 'ai';
  display_name: string;
  email: string | null;
  title: string | null;
  role: PersonRole | null;
  status: string;
  signed_in: boolean;
  created_at: string;
}

/** A member with their unit and line manager (lists, detail pages). */
export interface MemberRow extends Member {
  org_unit: { id: string; name: string | null } | null;
  manager: { id: string; name: string | null } | null;
}

export type OrgUnitKind = 'department' | 'team' | 'other';

export interface OrgUnit {
  id: string;
  name: string;
  kind: OrgUnitKind;
  parent_id: string | null;
  member_count?: number;
}

export const UNIT_KIND_LABELS: Record<OrgUnitKind, string> = {
  department: 'Department',
  team: 'Team',
  other: 'Group',
};

export interface Me {
  user: { email: string; name: string };
  member: Member | null;
  organization: Organization | null;
}

export const ROLE_LABELS: Record<PersonRole, string> = {
  admin: 'Admin',
  security_admin: 'Security admin',
  manager: 'Manager',
  member: 'Member',
};

export interface DirectReport {
  id: string;
  display_name: string;
  type: 'human' | 'ai';
  title: string | null;
  status: string;
  kind: 'line' | 'dotted';
}

export type AiState =
  | 'draft'
  | 'external_identity_pending'
  | 'identity_connected'
  | 'integrations_pending'
  | 'permissions_configured'
  | 'environment_ready'
  | 'active'
  | 'onboarding_failed'
  | 'suspended'
  | 'terminated';

export const AI_STATE_LABELS: Record<AiState, string> = {
  draft: 'Draft',
  external_identity_pending: 'Waiting for Google account',
  identity_connected: 'Google account linked',
  integrations_pending: 'Waiting for tools',
  permissions_configured: 'Permissions set',
  environment_ready: 'Environment ready',
  active: 'Active',
  onboarding_failed: 'Onboarding failed',
  suspended: 'Suspended',
  terminated: 'Terminated',
};

export interface RoleTemplate {
  key: string;
  name: string;
  summary: string;
  default_title: string;
  /** False: shown as coming soon, cannot be hired yet. */
  available: boolean;
  /** Its dev evidence: screenshots need a preview and a test user; a report does not. */
  evidence: 'screenshots' | 'report' | 'e2e';
  base_instructions: string;
  capabilities: string[];
  integrations: { key: string; required: boolean }[];
  defaults: { max_concurrency: number; max_open_tasks: number };
}

export interface Employee extends MemberRow {
  status: AiState;
  role_key: string;
  instructions: string;
  max_concurrency: number;
  max_open_tasks: number;
  suspension_reason: string | null;
  last_error: string | null;
}

export interface OnboardingCheck {
  key: string;
  label: string;
  status: 'passed' | 'pending' | 'failed';
  required: boolean;
  detail: string;
}

export type ConnectionStatus =
  'pending' | 'connected' | 'reauth_required' | 'revoked' | 'disconnected';

/** A linked account, e.g. the employee's company Google account. */
export interface ExternalIdentity {
  id: string;
  provider: 'google_workspace';
  email: string;
  hosted_domain: string | null;
  authentication_status: 'unverified' | 'verified' | 'failed';
  connection_status: ConnectionStatus;
  granted_scopes: string[];
  connected_at: string;
  last_verified_at: string | null;
  disconnected_at: string | null;
}

export interface EmployeeDetail {
  employee: Employee;
  template: RoleTemplate | null;
  onboarding: { state: AiState; onboarding: boolean; checks: OnboardingCheck[] };
  identities: ExternalIdentity[];
  google_configured: boolean;
  chat?: ChatStatus;
  gmail?: GmailStatus;
  /** Present when this employee reads and answers ticket comments. */
  ticket_intake?: TicketIntakeStatus | null;
  /** The organization's tools and this employee's own accounts on them. */
  tools?: {
    /** Credentials can be stored (TOKEN_ENCRYPTION_KEY is set). */
    configured: boolean;
    integrations: Integration[];
    connected: EmployeeTool[];
  };
}

/** A tool the organization uses (Jira): where it is and which projects may be used. */
export interface Integration {
  id: string;
  kind: string;
  base_url: string;
  site: string;
  /** Ticket trackers: allowed project keys. */
  projects: string[];
  /** Code hosts: which host ("bitbucket", "github"), whose repositories, which ones. */
  host: string | null;
  owner: string | null;
  repos: string[];
  /** The branch read by default; null: each repository's main branch. */
  branch: string | null;
  updated_at: string;
}

export interface RepoBuild {
  image?: string;
  install?: string;
  checks?: string[];
  /** Serves the app for dev evidence screenshots. */
  preview?: string;
  /** The app's sign-in page for screenshots, e.g. "/login". */
  previewLogin?: string;
  /** Databases next to the checks; absent: worked out from the repository. */
  services?: ServiceKind[];
}

/** A throwaway database the checks can get. */
export type ServiceKind = 'postgres' | 'mysql' | 'redis' | 'mongo';

export interface SetupFinding {
  level: 'error' | 'warning' | 'info';
  code: string;
  message: string;
  keys?: string[];
}

/** A repository an AI employee works in, and its setup check. */
export interface RepoSetup {
  id: string;
  repo: string;
  branch: string | null;
  status: 'queued' | 'checking' | 'ready' | 'needs_setup' | 'unsupported' | 'failed';
  stack: { key: string; label: string } | null;
  overrides: RepoBuild;
  build: {
    image: string;
    install: string | null;
    checks: { name: string; command: string }[];
    /** The test services the checks got, and where each was found. */
    services?: { kind: ServiceKind; label: string; from: string | null }[];
  } | null;
  findings: SetupFinding[];
  results: { name: string; command: string; ok: boolean; duration_ms: number; output?: string }[];
  keys: {
    name: string;
    kind: 'env' | 'file';
    use: 'install' | 'all' | 'preview';
    updated_at: string;
  }[];
  error: string | null;
  duration_ms: number | null;
  checked_at: string | null;
  updated_at: string;
}

/** Repositories the employee's code host account can open, for the picker. */
export interface AvailableRepos {
  host: string;
  owner: string;
  specialty: { label: string; stacks: string[] } | null;
  truncated: boolean;
  repos: {
    name: string;
    main_branch: string | null;
    updated_at: string | null;
    description: string | null;
    stack: { key: string; label: string; family: string } | null;
    outside_specialty: string | null;
    selected: boolean;
    branch: string | null;
  }[];
}

/** One piece of ticket work: the code for a ticket, and its pull request. */
export interface TicketWork {
  id: string;
  issue_key: string | null;
  repo: string;
  status: 'queued' | 'running' | 'waiting' | 'resumed' | 'done' | 'failed';
  /** What it asked, while waiting for an answer. */
  question: string | null;
  /** The session this one carries on from (after an answer). */
  continues: string | null;
  /** Set for a revision: changes for review comments on its pull request. */
  pull_request_id: string | null;
  base_branch: string | null;
  work_branch: string | null;
  pr_url: string | null;
  checks: { name: string; command: string; ok: boolean }[];
  /** The employee's Google Drive folder with this work's evidence. */
  evidence_url: string | null;
  /** A QA engineer's run: what it tested and found (null for code changes). */
  qa: {
    verdict: 'passed' | 'failed' | 'blocked';
    tested_url: string | null;
    tested_branch: string;
    passed: number;
    failed: number;
    flaky: number;
    bugs: { title: string; severity: 'high' | 'medium' | 'low' }[];
    blocked: string | null;
  } | null;
  rounds: number;
  error: string | null;
  answer: string | null;
  duration_ms: number | null;
  input_tokens: number | null;
  output_tokens: number | null;
  created_at: string;
  finished_at: string | null;
}

/** An AI employee's own account on one of the organization's tools. */
export interface EmployeeTool {
  id: string;
  kind: string;
  status: 'connected' | 'failed' | 'disconnected';
  account_name: string | null;
  account_email: string | null;
  can_act: boolean;
  answer_comments: boolean;
  last_verified_at: string | null;
  last_error: string | null;
  connected_at: string;
}

export interface TicketIntakeStatus {
  /** The tracker: "Jira". */
  tracker: string;
  site: string | null;
  last_polled_at: string | null;
  last_error: string | null;
}

export interface ChatStatus {
  configured: boolean;
  subscription: {
    state: 'active' | 'suspended';
    expire_time: string | null;
    last_event_at: string | null;
    last_error: string | null;
  } | null;
}

export interface GmailStatus {
  configured: boolean;
  mailbox: {
    email: string;
    watch_expiration: string | null;
    last_event_at: string | null;
    last_synced_at: string | null;
    last_error: string | null;
  } | null;
}
