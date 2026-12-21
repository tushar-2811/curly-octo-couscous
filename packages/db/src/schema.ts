import type {
  ColumnType,
  Generated,
  GeneratedAlways,
  Insertable,
  Selectable,
  Updateable,
} from 'kysely';

/**
 * Kysely table types, keyed "schema.table". Each module owns one Postgres schema
 * (Technical architecture §2); tables are added as features land.
 */

type Timestamp = ColumnType<Date, Date | string | undefined, Date | string>;
type Json<T = unknown> = ColumnType<T, T | string | undefined, T | string>;

/** Versioned JSONB settings document (Core Orchestrator design §18.2). */
export interface SettingsDocument<V = Record<string, unknown>> {
  schema: string;
  revision: number;
  updatedAt?: string;
  updatedBy?: string;
  value: V;
}

export interface OrganizationsTable {
  id: Generated<string>;
  name: string;
  slug: string;
  domain: string;
  google_customer_id: string | null;
  status: Generated<'active' | 'suspended'>;
  data_region: Generated<string>;
  settings: Generated<Json<SettingsDocument>>;
  created_at: Timestamp;
  updated_at: Timestamp;
  /** Off switch: while set, its AI employees take on no new work (reason shown to people). */
  ai_paused_at: ColumnType<Date | null, Date | null | undefined, Date | null>;
  ai_paused_reason: string | null;
  /** Most model tokens its AI employees may use in a calendar month; null: no limit. */
  monthly_token_limit: ColumnType<string | null, number | null | undefined, number | null>;
}

export type MemberType = 'human' | 'ai';
export type PersonRole = 'admin' | 'security_admin' | 'manager' | 'member';

export interface MembersTable {
  id: Generated<string>;
  org_id: string;
  type: MemberType;
  display_name: string;
  email: string | null;
  title: string | null;
  person_role: PersonRole | null;
  auth_subject: string | null;
  status: Generated<string>;
  onboarding_checks: Json<SettingsDocument> | null;
  org_unit_id: string | null;
  suspension_reason: SuspensionReason | null;
  last_error: string | null;
  created_at: Timestamp;
  updated_at: Timestamp;
}

/** AI employee lifecycle (Identity linking §2). People use 'active' | 'deactivated'. */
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

export type SuspensionReason =
  | 'identity_revoked'
  | 'token_invalid'
  | 'integration_lost'
  | 'budget_exhausted'
  | 'manual'
  | 'security';

export interface AiProfilesTable {
  member_id: string;
  org_id: string;
  role_key: string;
  instructions: Generated<string>;
  /** JSON array; insert or update with a JSON string. */
  capabilities: ColumnType<string[], string | undefined, string>;
  max_open_tasks: Generated<number>;
  model_policy: ColumnType<Record<string, unknown>, string | undefined, string>;
  created_at: Timestamp;
  updated_at: Timestamp;
}

export type OrgUnitKind = 'department' | 'team' | 'other';

export interface OrgUnitsTable {
  id: Generated<string>;
  org_id: string;
  parent_id: string | null;
  kind: OrgUnitKind;
  name: string;
  created_at: Timestamp;
  updated_at: Timestamp;
}

export type ReportingKind = 'line' | 'dotted';

export interface ReportingLinesTable {
  org_id: string;
  member_id: string;
  manager_member_id: string;
  kind: ReportingKind;
  created_at: Timestamp;
}

export type IdentityProvider = 'google_workspace';
export type AuthenticationStatus = 'unverified' | 'verified' | 'failed';
export type ConnectionStatus =
  'pending' | 'connected' | 'reauth_required' | 'revoked' | 'disconnected';

/** An account an employee uses, e.g. its company Google account (Identity linking §3). */
export interface ExternalIdentitiesTable {
  id: Generated<string>;
  org_id: string;
  member_id: string;
  provider: IdentityProvider;
  /** Google's stable `sub`, never the email. */
  provider_user_id: string;
  email_address: string;
  hosted_domain: string | null;
  authentication_status: Generated<AuthenticationStatus>;
  granted_scopes: ColumnType<string[], string[] | undefined, string[]>;
  connection_status: Generated<ConnectionStatus>;
  is_primary: Generated<boolean>;
  credential_ref: string | null;
  last_verified_at: Timestamp | null;
  last_error: string | null;
  connected_at: Timestamp;
  disconnected_at: Timestamp | null;
  created_by: string | null;
  created_at: Timestamp;
  updated_at: Timestamp;
}

/** A pending OAuth sign-in. Single use, expires after 10 minutes. */
export interface OauthLinkRequestsTable {
  state_hash: string;
  org_id: string;
  member_id: string;
  provider: IdentityProvider;
  expected_email: string;
  nonce_hash: string;
  /** Encrypted. */
  pkce_verifier: string;
  requested_scopes: string[];
  created_by: string;
  created_at: Timestamp;
  expires_at: Timestamp;
  consumed_at: Timestamp | null;
}

/** Encrypted secret values such as refresh tokens. Never returned by the API. */
export interface SecretsTable {
  id: Generated<string>;
  org_id: string;
  purpose: string;
  ciphertext: string;
  created_at: Timestamp;
}

export interface AuditLogsTable {
  id: Generated<string>;
  org_id: string | null;
  occurred_at: Timestamp;
  actor_type: 'member' | 'system';
  actor_member_id: string | null;
  on_behalf_of_member_id: string | null;
  task_id: string | null;
  execution_id: string | null;
  action: string;
  resource_type: string;
  resource_id: string | null;
  outcome: 'success' | 'denied' | 'failure';
  request_id: string | null;
  details: Json<Record<string, unknown>>;
  details_hash: string;
  details_uri: string | null;
}

export interface OutboxEventsTable {
  id: Generated<string>;
  org_id: string | null;
  type: string;
  version: Generated<number>;
  aggregate_type: string;
  aggregate_id: string;
  aggregate_version: Generated<number>;
  data: Json<Record<string, unknown>>;
  request_id: string | null;
  created_at: Timestamp;
  attempts: Generated<number>;
  next_attempt_at: Timestamp | null;
  dead: Generated<boolean>;
}

/** A connector id: google_chat, gmail, jira, simulated, … (the engine's channel registry). */
export type MessageSource = string;
export type SpaceType = 'direct' | 'group' | 'space' | 'email';
export type MessageStatus = 'received' | 'processing' | 'decided' | 'failed';
export type DecisionAction =
  'ignore' | 'remember' | 'reply' | 'acknowledge' | 'decline' | 'needs_review';

/** A Chat message or email an AI employee received (Phase 2). Stored once per provider id. */
export interface InboundMessagesTable {
  id: Generated<string>;
  org_id: string;
  employee_id: string;
  source: MessageSource;
  external_id: string;
  thread_key: string | null;
  space_name: string | null;
  space_type: SpaceType | null;
  sender_email: string | null;
  sender_name: string | null;
  sender_member_id: string | null;
  subject: string | null;
  body: string;
  mentions: ColumnType<string[], string[] | undefined, string[]>;
  to_addresses: ColumnType<string[], string[] | undefined, string[]>;
  cc_addresses: ColumnType<string[], string[] | undefined, string[]>;
  sent_at: Timestamp;
  received_at: Timestamp;
  status: Generated<MessageStatus>;
  last_error: string | null;
  /** Generated: thread, else space, else the direct chat with the sender. */
  conversation_key: GeneratedAlways<string>;
  /** Chat thread to reply in (Chat's resource name). */
  reply_thread: ColumnType<string | null, string | null | undefined, string | null>;
  space_display_name: ColumnType<string | null, string | null | undefined, string | null>;
  /** Email only: the Message-ID and References headers, for threading a reply. */
  email_message_id: ColumnType<string | null, string | null | undefined, string | null>;
  email_references: ColumnType<string | null, string | null | undefined, string | null>;
  /** The sender's account on the source, e.g. their Jira account id. */
  sender_external_id: ColumnType<string | null, string | null | undefined, string | null>;
  /**
   * The later message from the same person in the same conversation that this one is read
   * with (sent before they stopped typing, or while its reply was written). Null otherwise.
   */
  merged_into: ColumnType<string | null, string | null | undefined, string | null>;
}

/** What the employee decided to do with a message, and why. */
export interface MessageDecisionsTable {
  id: Generated<string>;
  org_id: string;
  message_id: string;
  facts: Json<Record<string, unknown>>;
  classification: Json<Record<string, unknown>> | null;
  action: DecisionAction;
  reasons: ColumnType<string[], string[] | undefined, string[]>;
  needs: ColumnType<string[], string[] | undefined, string[]>;
  model: string | null;
  prompt_version: string | null;
  latency_ms: number | null;
  input_tokens: number | null;
  output_tokens: number | null;
  error_code: string | null;
  created_at: Timestamp;
}

export type MemoryKind =
  | 'message'
  | 'decision'
  | 'action_item'
  | 'requirement'
  | 'technical_fact'
  | 'person_fact'
  | 'summary';
export type MemoryScope = 'direct' | 'space' | 'org';

/** Something an AI employee knows, tied to its source and to who could see the source. */
export interface MemoryItemsTable {
  id: Generated<string>;
  org_id: string;
  employee_id: string;
  kind: MemoryKind;
  content: string;
  source_type: 'inbound_message' | 'outbound_message';
  source_id: string;
  scope: MemoryScope;
  space_name: string | null;
  audience: ColumnType<string[], string[] | undefined, string[]>;
  author_member_id: string | null;
  occurred_at: Timestamp;
  /** pgvector text form, "[0.1,0.2,…]". Null until embedded. */
  embedding: string | null;
  embedding_model: string | null;
  conversation_key: string | null;
  confidence: Generated<number>;
  status: Generated<'active' | 'superseded' | 'deleted'>;
  created_at: Timestamp;
}

export interface SpaceMembersTable {
  org_id: string;
  employee_id: string;
  space_name: string;
  member_id: string;
  last_seen_at: Timestamp;
}

export interface MemorySourcesTable {
  org_id: string;
  memory_id: string;
  message_id: string;
}

/** How far fact extraction has read a conversation. */
export interface ConversationDigestsTable {
  org_id: string;
  employee_id: string;
  conversation_key: string;
  last_message_id: string;
  runs: Generated<number>;
  facts_added: Generated<number>;
  last_run_at: Timestamp;
  last_error: string | null;
}

/** held: not sent, because a newer message from the same person came while it was written. */
export type OutboundStatus = 'draft' | 'queued' | 'sent' | 'failed' | 'held';

/** A reply or "looking into it" note from an AI employee. */
export interface OutboundMessagesTable {
  id: Generated<string>;
  org_id: string;
  employee_id: string;
  in_reply_to: string;
  /** ask: a question to a colleague, sent in a direct chat with them (colleague_questions). */
  kind: 'reply' | 'ack' | 'update' | 'ask';
  body: string;
  status: Generated<OutboundStatus>;
  answered: 'yes' | 'partly' | 'no' | null;
  sources: Json<{ memory_id: string; snippet: string }[]>;
  model: string | null;
  latency_ms: number | null;
  input_tokens: number | null;
  output_tokens: number | null;
  error_code: string | null;
  created_at: Timestamp;
  sent_at: Timestamp | null;
  /** The Chat message created for it. */
  external_id: ColumnType<string | null, string | null | undefined, string | null>;
  /** Who the reply @mentions; the body has "@Name" for each. */
  mentions: ColumnType<ReplyMention[], string | undefined, string>;
}

export interface ReplyMention {
  name: string;
  email: string | null;
  /** The person's account per service, e.g. { google_chat: "users/123", jira: "5b10…" }. */
  handles?: Record<string, string>;
  /** Older replies: the Chat user and Jira account, before handles. */
  chat_user?: string | null;
  jira_account?: string | null;
}

/** How far an organization's ticket comments have been read, per ticket tracker. */
export interface TicketCursorsTable {
  org_id: string;
  provider: Generated<string>;
  site: string;
  last_comment_at: Timestamp;
  last_polled_at: Timestamp | null;
  last_error: string | null;
  updated_at: Timestamp;
}

/** A person's account on a service (Chat user, Jira account, Slack member), learnt from their messages. */
export interface PeopleAccountsTable {
  org_id: string;
  provider: string;
  handle: string;
  email: string | null;
  display_name: string | null;
  updated_at: Timestamp;
}

export type TicketActionKind = 'comment' | 'transition' | 'assign' | 'work';

/** A ticket change the employee made (or decided not to), once per message and step. */
export interface TicketActionsTable {
  id: Generated<string>;
  org_id: string;
  employee_id: string;
  provider: Generated<string>;
  message_id: string;
  seq: number;
  issue_key: string;
  kind: TicketActionKind;
  request: ColumnType<Record<string, unknown>, string, string>;
  status: Generated<'planned' | 'done' | 'skipped' | 'failed'>;
  result: ColumnType<Record<string, unknown> | null, string | null | undefined, string | null>;
  error: string | null;
  created_at: Timestamp;
  updated_at: Timestamp;
}

/** An employee's Workspace Events subscription to its Chat messages. */
export interface ChatSubscriptionsTable {
  id: Generated<string>;
  org_id: string;
  employee_id: string;
  subscription_name: string;
  target_resource: string;
  state: Generated<'active' | 'suspended' | 'deleted'>;
  expire_time: Timestamp | null;
  last_event_at: Timestamp | null;
  last_error: string | null;
  created_at: Timestamp;
  updated_at: Timestamp;
}

/** An employee's Gmail watch and how far its mailbox history has been read. */
export interface GmailMailboxesTable {
  id: Generated<string>;
  org_id: string;
  employee_id: string;
  email_address: string;
  /** Gmail history id (int8; read as a string). */
  history_id: ColumnType<string | null, string | null | undefined, string | null>;
  watch_expiration: Timestamp | null;
  watched_at: Timestamp | null;
  /** Read inbox mail received after this on the next sync (set when a watch starts). */
  backfill_after: ColumnType<Date | null, Date | string | null | undefined, Date | string | null>;
  last_event_at: Timestamp | null;
  last_synced_at: Timestamp | null;
  last_error: string | null;
  created_at: Timestamp;
  updated_at: Timestamp;
}

/** A tool the organization uses (Jira): where it is and its settings. */
export interface IntegrationsTable {
  id: Generated<string>;
  org_id: string;
  kind: string;
  base_url: string;
  settings: ColumnType<IntegrationSettings, string | undefined, string>;
  created_by: string | null;
  created_at: Timestamp;
  updated_at: Timestamp;
}

export interface IntegrationSettings {
  /** Ticket trackers: project keys the AI employees may use, e.g. ["PF"]. Empty: all they can see. */
  projects?: string[];
  /** Code hosts: which host ("github"), whose repositories, and which ones may be used. */
  host?: string;
  owner?: string;
  repos?: string[];
  /** The branch to read by default; empty: each repository's main branch. */
  branch?: string;
}

/** How ticket work installs and checks a repository, in a container (set by an admin). */
export interface RepoBuild {
  /** The container image, e.g. "node:20". */
  image?: string;
  /** Run once, with network, e.g. "npm ci". */
  install?: string;
  /** Run after each change, without network, e.g. ["npm run lint", "npm test"]. */
  checks?: string[];
  /** Serves the app for dev evidence screenshots, e.g. "npm run dev". Default: dev or start. */
  preview?: string;
  /** The app's sign-in page, e.g. "/login": screenshots sign in there as the test user. */
  previewLogin?: string;
  /** Databases started next to the checks; absent: worked out from the repository. */
  services?: ServiceKind[];
}

/** A database the checks can get, thrown away after the work. */
export type ServiceKind = 'postgres' | 'mysql' | 'redis' | 'mongo';

/** A key a project needs; the value is in platform.secrets. */
export interface RepoSecret {
  /** An environment variable name ("API_URL") or a file path in the repository (".npmrc"). */
  name: string;
  kind: 'env' | 'file';
  /**
   * "install": only while installing dependencies; "all": also for the checks; "preview":
   * only to sign in as the test user for screenshots (given to the browser, never the app).
   */
  use: 'install' | 'all' | 'preview';
  ref: string;
  updated_at: string;
}

export interface SetupFinding {
  level: 'error' | 'warning' | 'info';
  /** "install_failed", "env_example", "private_registry"… */
  code: string;
  message: string;
  /** Keys it suggests adding, e.g. names from .env.example. */
  keys?: string[];
}

export type RepoSetupStatus =
  'queued' | 'checking' | 'ready' | 'needs_setup' | 'unsupported' | 'failed';

/** The repositories an AI employee works in (each has a shared setup in repo_setups). */
export interface EmployeeReposTable {
  org_id: string;
  member_id: string;
  repo: string;
  created_at: Generated<Date>;
}

export interface RepoSetupsTable {
  id: Generated<string>;
  org_id: string;
  integration_id: string;
  repo: string;
  /** The branch to work from; null: the repository's main branch. */
  branch: string | null;
  /** The employee whose code host account runs the check. */
  checked_by: string | null;
  status: Generated<RepoSetupStatus>;
  stack_key: string | null;
  stack_label: string | null;
  overrides: ColumnType<RepoBuild, string | undefined, string>;
  /** What the last check used: image, install, checks. */
  build: ColumnType<
    {
      image: string;
      install: string | null;
      checks: { name: string; command: string }[];
      /** The test services the checks got, and where each was found. */
      services?: { kind: ServiceKind; label: string; from: string | null }[];
    } | null,
    string | null | undefined,
    string | null
  >;
  findings: ColumnType<SetupFinding[], string | undefined, string>;
  results: ColumnType<WorkCheck[], string | undefined, string>;
  secrets: ColumnType<RepoSecret[], string | undefined, string>;
  duration_ms: number | null;
  error: string | null;
  checked_at: Date | null;
  created_at: Generated<Date>;
  updated_at: Generated<Date>;
}

export type EmployeeToolStatus = 'connected' | 'failed' | 'disconnected';

/** An AI employee's own account on one of the organization's tools. */
export interface EmployeeToolsTable {
  id: Generated<string>;
  org_id: string;
  member_id: string;
  integration_id: string;
  kind: string;
  account_id: string | null;
  account_name: string | null;
  account_email: string | null;
  credential_ref: string | null;
  status: Generated<EmployeeToolStatus>;
  /** May comment on, move and take tickets when asked. */
  can_act: Generated<boolean>;
  /** Reads and answers comments that mention it. */
  answer_comments: Generated<boolean>;
  last_verified_at: Timestamp | null;
  last_error: string | null;
  created_by: string | null;
  created_at: Timestamp;
  updated_at: Timestamp;
}

/** A code question (or change) an employee handed to its coding agent. */
export interface CodeSessionsTable {
  id: Generated<string>;
  org_id: string;
  employee_id: string;
  message_id: string;
  kind: Generated<'question' | 'change'>;
  host: string;
  repo: string;
  commit_sha: string | null;
  branch: ColumnType<string | null, string | null | undefined, string | null>;
  agent: string;
  model: string | null;
  status: Generated<CodeSessionStatus>;
  answer: string | null;
  files: ColumnType<{ path: string; why: string }[], string | undefined, string>;
  confident: boolean | null;
  input_tokens: number | null;
  output_tokens: number | null;
  duration_ms: number | null;
  error: string | null;
  /** Ticket work: the ticket, the branch it started from and its own branch. */
  issue_key: ColumnType<string | null, string | null | undefined, string | null>;
  base_branch: ColumnType<string | null, string | null | undefined, string | null>;
  work_branch: ColumnType<string | null, string | null | undefined, string | null>;
  /** Ticket work: what was asked, in the requester's words. */
  request: ColumnType<string | null, string | null | undefined, string | null>;
  /** Ticket work: the checks run in the last round and how each ended. */
  checks: ColumnType<WorkCheck[], string | undefined, string>;
  /** Ticket work: how many times the agent changed the code. */
  rounds: Generated<number>;
  pr_url: ColumnType<string | null, string | null | undefined, string | null>;
  started_at: ColumnType<Date | null, Date | null | undefined, Date | null>;
  finished_at: ColumnType<Date | null, Date | null | undefined, Date | null>;
  /** Ticket work: what it asked, while waiting for an answer. */
  question: ColumnType<string | null, string | null | undefined, string | null>;
  /** The session that carried on after the answer, and the one this carries on from. */
  continued_by: ColumnType<string | null, string | null | undefined, string | null>;
  continues: ColumnType<string | null, string | null | undefined, string | null>;
  /** A revision: the pull request whose review comments this session addresses. */
  pull_request_id: ColumnType<string | null, string | null | undefined, string | null>;
  /** A QA run: its report (null for other work). */
  qa_report: ColumnType<QaReport | null, string | null | undefined, string | null>;
  /** A developer's fix run: the QA session whose report it fixes (migration 0037). */
  qa_for: ColumnType<string | null, string | null | undefined, string | null>;
  /** The employee's Google Drive folder with this work's evidence (migration 0036). */
  evidence_url: ColumnType<string | null, string | null | undefined, string | null>;
  created_at: Timestamp;
  updated_at: Timestamp;
}

/** A pull request an AI employee opened, watched for review comments while open. */
export interface PullRequestsTable {
  id: Generated<string>;
  org_id: string;
  employee_id: string;
  /** The session that opened it, and the message that asked for the work. */
  session_id: string;
  message_id: string;
  host: string;
  repo: string;
  /** The number (GitHub) or id (Bitbucket) in its repository. */
  number: string;
  url: string;
  issue_key: string | null;
  branch: string;
  base_branch: string;
  state: Generated<PullRequestState>;
  /** Comments up to here were read; ids of those already handled. */
  seen_until: Generated<Date>;
  seen_ids: ColumnType<string[], string | undefined, string>;
  /** Revision sessions started for it. */
  revisions: Generated<number>;
  checked_at: ColumnType<Date | null, Date | null | undefined, Date | null>;
  error: ColumnType<string | null, string | null | undefined, string | null>;
  /** When it was merged or closed. */
  closed_at: ColumnType<Date | null, Date | null | undefined, Date | null>;
  created_at: Generated<Date>;
  updated_at: Generated<Date>;
}

/** Work asked for without a ticket: waiting for someone to name the ticket. */
export interface TicketRequestsTable {
  id: Generated<string>;
  org_id: string;
  employee_id: string;
  message_id: string;
  conversation_key: string;
  requester: string;
  request: string;
  status: Generated<'waiting' | 'started'>;
  issue_key: ColumnType<string | null, string | null | undefined, string | null>;
  started_by: ColumnType<string | null, string | null | undefined, string | null>;
  created_at: Generated<Date>;
  updated_at: Generated<Date>;
}

/**
 * A question an AI employee asked a colleague because it couldn't answer something itself.
 * The answer goes back to the conversation of `message_id`.
 */
export interface ColleagueQuestionsTable {
  id: Generated<string>;
  org_id: string;
  employee_id: string;
  colleague_id: string;
  message_id: string;
  /** The 'ask' outbound message that carries the question. */
  outbound_id: string;
  question: string;
  status: Generated<ColleagueQuestionStatus>;
  /** The direct chat it was asked in, once sent. */
  space_name: ColumnType<string | null, string | null | undefined, string | null>;
  asked_at: ColumnType<Date | null, Date | null | undefined, Date | null>;
  answer_message_id: ColumnType<string | null, string | null | undefined, string | null>;
  answer: ColumnType<string | null, string | null | undefined, string | null>;
  error: ColumnType<string | null, string | null | undefined, string | null>;
  /** The 'ask' message that reminds the colleague, halfway through the wait (at most one). */
  reminder_outbound_id: ColumnType<string | null, string | null | undefined, string | null>;
  reminded_at: ColumnType<Date | null, Date | null | undefined, Date | null>;
  created_at: Generated<Date>;
  updated_at: Generated<Date>;
}

export type ColleagueQuestionStatus = 'open' | 'answered' | 'expired' | 'failed';
export type ColleagueQuestion = Selectable<ColleagueQuestionsTable>;

/** Someone who asked for private beta access on the website. */
export interface BetaWaitlistTable {
  id: Generated<string>;
  email: string;
  name: string;
  company: string;
  role: string | null;
  team_size: BetaTeamSize | null;
  use_case: string | null;
  source: string | null;
  status: Generated<'requested' | 'approved' | 'declined'>;
  requested_at: Generated<Date>;
  decided_at: ColumnType<Date | null, Date | null | undefined, Date | null>;
  updated_at: Generated<Date>;
}

export type BetaTeamSize = '1-10' | '11-50' | '51-200' | '201-1000' | '1000+';
export type BetaWaitlistEntry = Selectable<BetaWaitlistTable>;

/** Who may register an organization while sign-up is invite-only: an email or a domain. */
export interface BetaAccessTable {
  id: Generated<string>;
  kind: 'email' | 'domain';
  value: string;
  note: string | null;
  created_at: Generated<Date>;
}

/** A product analytics event (see packages/platform/src/events.ts). */
export interface ProductEventsTable {
  id: Generated<string>;
  name: string;
  occurred_at: Generated<Date>;
  source: 'web' | 'worker';
  org_id: string | null;
  member_id: string | null;
  employee_id: string | null;
  properties: Json<Record<string, string | number | boolean>>;
  dedupe_key: string | null;
  forwarded_at: Date | null;
  forward_attempts: Generated<number>;
}

export type PullRequestState = 'open' | 'merged' | 'closed';
export type PullRequestRow = Selectable<PullRequestsTable>;

/** waiting: asked a question; resumed: answered, and continued in another session. */
export type CodeSessionStatus = 'queued' | 'running' | 'waiting' | 'resumed' | 'done' | 'failed';

/** What a QA run found: the verdict, what it tested, each case and the bugs. */
export interface QaReport {
  /** passed: every test passed; failed: a bug was found; blocked: it could not test. */
  verdict: 'passed' | 'failed' | 'blocked';
  tested: {
    /** A pull request, or the base branch when the ticket has no open pull request. */
    kind: 'pull_request' | 'branch';
    url: string | null;
    number: string | null;
    branch: string;
    base: string | null;
    commit: string | null;
  };
  cases: {
    test: string;
    result: 'passed' | 'failed' | 'flaky' | 'skipped';
    steps: string[];
    expected: string;
    error: string | null;
  }[];
  bugs: { test: string; title: string; actual: string; severity: 'high' | 'medium' | 'low' }[];
  /** Why it could not test, when blocked. */
  blocked: string | null;
}

export interface WorkCheck {
  name: string;
  command: string;
  ok: boolean;
  /** The end of its output, when it failed. */
  output?: string;
  duration_ms: number;
}

export interface Database {
  'workforce.organizations': OrganizationsTable;
  'workforce.members': MembersTable;
  'workforce.org_units': OrgUnitsTable;
  'workforce.reporting_lines': ReportingLinesTable;
  'workforce.ai_profiles': AiProfilesTable;
  'workforce.external_identities': ExternalIdentitiesTable;
  'workforce.oauth_link_requests': OauthLinkRequestsTable;
  'platform.secrets': SecretsTable;
  'conversations.inbound_messages': InboundMessagesTable;
  'conversations.message_decisions': MessageDecisionsTable;
  'conversations.outbound_messages': OutboundMessagesTable;
  'conversations.chat_subscriptions': ChatSubscriptionsTable;
  'conversations.gmail_mailboxes': GmailMailboxesTable;
  'conversations.people_accounts': PeopleAccountsTable;
  'workforce.integrations': IntegrationsTable;
  'workforce.employee_tools': EmployeeToolsTable;
  'workforce.repo_setups': RepoSetupsTable;
  'workforce.employee_repos': EmployeeReposTable;
  'conversations.code_sessions': CodeSessionsTable;
  'conversations.pull_requests': PullRequestsTable;
  'conversations.ticket_requests': TicketRequestsTable;
  'conversations.colleague_questions': ColleagueQuestionsTable;
  'conversations.ticket_actions': TicketActionsTable;
  'conversations.ticket_cursors': TicketCursorsTable;
  'knowledge.memory_items': MemoryItemsTable;
  'knowledge.space_members': SpaceMembersTable;
  'knowledge.memory_sources': MemorySourcesTable;
  'knowledge.conversation_digests': ConversationDigestsTable;
  'platform.audit_logs': AuditLogsTable;
  'platform.beta_waitlist': BetaWaitlistTable;
  'platform.beta_access': BetaAccessTable;
  'platform.product_events': ProductEventsTable;
  'platform.outbox_events': OutboxEventsTable;
}

export type Organization = Selectable<OrganizationsTable>;
export type NewOrganization = Insertable<OrganizationsTable>;
export type OrganizationUpdate = Updateable<OrganizationsTable>;
export type Member = Selectable<MembersTable>;
export type NewMember = Insertable<MembersTable>;
export type AuditLog = Selectable<AuditLogsTable>;
export type OrgUnit = Selectable<OrgUnitsTable>;
export type ReportingLine = Selectable<ReportingLinesTable>;
export type AiProfile = Selectable<AiProfilesTable>;
export type ExternalIdentity = Selectable<ExternalIdentitiesTable>;
export type OauthLinkRequest = Selectable<OauthLinkRequestsTable>;
export type InboundMessage = Selectable<InboundMessagesTable>;
export type MessageDecision = Selectable<MessageDecisionsTable>;
export type MemoryItem = Selectable<MemoryItemsTable>;
export type OutboundMessage = Selectable<OutboundMessagesTable>;
export type ChatSubscription = Selectable<ChatSubscriptionsTable>;
export type GmailMailbox = Selectable<GmailMailboxesTable>;
export type TicketAction = Selectable<TicketActionsTable>;
export type Integration = Selectable<IntegrationsTable>;
export type EmployeeTool = Selectable<EmployeeToolsTable>;
export type CodeSession = Selectable<CodeSessionsTable>;
export type RepoSetup = Selectable<RepoSetupsTable>;
