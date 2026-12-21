/**
 * Engine (Phase 2): what an AI employee does with the messages it receives. Addressing
 * facts, the classifier, the decision rules and the message store. Memory and answers
 * build on this.
 */
export {
  ADDRESSED,
  CLASSIFICATION_JSON_SCHEMA,
  classificationSchema,
  INTENTS,
  NEEDS,
  PROMPT_VERSION,
  URGENCIES,
  type Addressed,
  type Classification,
  type Intent,
  type Need,
} from './classification';
export { classifyMessage, reconcile } from './classifier';
export { decide, DEFAULT_POLICY, type Decision, type DecisionPolicy } from './decide';
export { computeFacts, directlyAddressed, nameAppears, type AddressingFacts } from './facts';
export {
  LlmError,
  OpenAiLlm,
  type LlmErrorCode,
  type StructuredLlm,
  type StructuredRequest,
  type StructuredResult,
} from './llm';
export {
  listInbox,
  loadProcessed,
  MAX_BODY,
  recordInbound,
  staleMessages,
  type InboundInput,
  type InboxEntry,
} from './messages';
export { createModels, type ModelSettings } from './models';
export { EngineError, processMessage, type EngineDeps, type ProcessResult } from './process';
export { holdForNewer, quietMs, settleWait, standDownForNewer } from './bursts';
export { currentWork } from './code/current';
export { conversationBlock, MAX_MESSAGES } from './context';
export {
  ackText,
  ANSWER_JSON_SCHEMA,
  ANSWER_PROMPT_VERSION,
  answerPrompt,
  draftReply,
  replyTask,
  type AnswerInput,
  type Evidence,
  type ReplyTask,
} from './answer';
export {
  EmbeddingError,
  toVectorLiteral,
  VoyageEmbedder,
  type Embedder,
  type EmbedResult,
} from './embeddings';
export {
  embedPending,
  embedQuery,
  messageMemoryText,
  readersFor,
  rememberMessage,
  searchMemory,
  wordsQuery,
  type MemoryHit,
  type Readers,
} from './memory';
// Ticket trackers: a generic interface, with Jira as one connector.
export {
  ticketText,
  TicketError,
  type FeedComment,
  type Inline,
  type RichText,
  type Ticket,
  type TicketErrorCode,
  type TicketPerson,
  type TicketReader,
  type TicketTransition,
  type TicketUser,
  type TicketWriter,
} from './tickets/types';
export {
  adfToText,
  JIRA_KEY,
  JiraCloudClient,
  OWN_COMMENT_PROPERTY,
  richTextToAdf,
  type AdfNode,
} from './tickets/jira';
export { noteTicketPollError, pollTicketComments } from './tickets/intake';
export {
  defaultTrackers,
  TicketDirectory,
  type EmployeeTickets,
  type TrackerFactory,
} from './tickets/directory';
export { replyBody, sendTicketReply, ticketCommentSender } from './tickets/reply';
export { searchKeywords, ticketEvidence, type TicketEvidence } from './tickets/evidence';
export {
  commentBody,
  runTicketActions,
  TICKET_ACTIONS_PROMPT_VERSION,
  type TicketActionOutcome,
} from './tickets/actions';
// Channels: profiles in a registry, a sender per channel.
export {
  channelFor,
  GMAIL,
  GOOGLE_CHAT,
  handlesForIdentity,
  knownChannels,
  registerChannel,
  registerIdentityHandles,
  SIMULATED,
  ticketComments,
} from './channels/registry';
export type { ChannelProfile, ChannelSender, ReplyTarget } from './channels/types';
export { orgChartEvidence } from './org-chart';
export {
  applyMentions,
  handlesOf,
  mentionablePeople,
  rememberAccount,
  renderMentions,
  type Mentionable,
} from './mentions';
export {
  conversationsToDigest,
  extractConversationFacts,
  FACT_KINDS,
  listFacts,
  pendingConversations,
  type FactEntry,
  FACT_PROMPT_VERSION,
  type ExtractResult,
  type FactKind,
} from './facts-extract';
export { GoogleApiError, type GoogleErrorCode } from './google/errors';
export { GoogleTokenBroker, type AccessToken } from './google/token-broker';
export {
  DRIVE_FILE_SCOPE,
  EVIDENCE_ROOT,
  GoogleDrive,
  type EvidenceDrive,
  type EvidenceFile,
  type SavedEvidence,
} from './google/drive';
export {
  GoogleWorkspace,
  type ChatMessage,
  type ChatSpace,
  type Person,
  type PulledMessage,
  type WorkspaceSubscription,
} from './google/workspace';
export {
  parseServiceAccountKey,
  PubSubEvents,
  readServiceAccountKey,
  ServiceAccountTokens,
  type ServiceAccountKey,
} from './google/pubsub';
export {
  ALL_SPACES,
  chatEmployees,
  ensureChatSubscription,
  eventMessageNames,
  handleChatEvent,
  ingestChatMessage,
  MESSAGE_CREATED,
  noteSubscriptionError,
  chatSender,
  postChatReply,
  type ChatDeps,
} from './google/chat';
export {
  followUpOverdueQuestions,
  remindColleagues,
  sendQueuedReplies,
  sendReply,
  type DeliveryDeps,
} from './channels/delivery';
export { ANSWER_WAIT_MINUTES, MAX_OPEN_QUESTIONS, MAX_PER_COLLEAGUE_PER_DAY } from './colleagues';
export { aiAllowance, tokensUsedThisMonth, type Allowance } from './allowance';
export {
  ensureGmailWatch,
  gmailEmployees,
  gmailNotification,
  handleGmailEvent,
  ingestEmail,
  noteMailboxError,
  emailSender,
  sendEmailReply,
  syncMailbox,
  type GmailDeps,
} from './google/gmail';
export {
  automatedReason,
  buildReplyMime,
  extractBody,
  parseAddressList,
  stripQuoted,
  OUTBOUND_HEADER,
} from './google/email';
// Code hosts: Bitbucket and GitHub, the account an AI employee uses for code.
export {
  CodeHostError,
  type CodeHostAccount,
  type CodeHostClient,
  type CodeHostErrorCode,
  type NewPullRequest,
  type PullRequest,
  type PullRequestComment,
  type PullRequestState,
  type RepoAccess,
} from './code/types';
export { BitbucketClient, BITBUCKET_GIT_USER, BITBUCKET_SCOPES } from './code/bitbucket';
export { GitHubClient } from './code/github';
export {
  CodeAgentError,
  CODE_QUESTION_PROMPT_VERSION,
  codeQuestionPrompt,
  CodexAgent,
  type CodeAgent,
  type CodeAnswer,
  type CodeQuestion,
  type McpServerCommand,
  type WorkSetup,
  type WorkThread,
  type WorkTurn,
} from './code/agent';
export { LocalSandbox, SandboxError, type Checkout, type Sandbox } from './code/sandbox';
export {
  answerCodeQuestion,
  chooseRepo,
  cloneUrls,
  codeAccountFor,
  type CodeAccount,
  type CodeDeps,
} from './code/questions';
export { resolveBuild, type ResolvedBuild } from './code/build';
export {
  ContainerError,
  DockerContainers,
  findDocker,
  type ContainerResult,
  type ContainerRun,
  type RunningContainer,
  type WorkContainers,
  type WorkSession,
} from './code/container';
export { workBranchName, WORK_LIMITS } from './code/git';
export {
  claimWorkSlot,
  codeHostFor,
  openTickets,
  queueTicketWork,
  resumeTicketWork,
  runTicketWork,
  TICKET_WORK_PROMPT_VERSION,
  type QueueResult,
  type WorkDeps,
  type WorkOutcome,
} from './code/work';
export {
  checkPullRequest,
  isOwnReply,
  openPullRequests,
  replySignature,
  type ReviewCheck,
  type ReviewDeps,
} from './code/reviews';
// Figma: the designs frontend AI employees build from.
export {
  FigmaClient,
  FigmaError,
  figmaLinks,
  frameSpec,
  type DesignFrame,
  type DesignReader,
  type FigmaAccount,
  type FigmaLink,
} from './design/figma';
export { figmaAccountFor } from './design/for-work';
export {
  evidenceComment,
  evidencePages,
  playwrightVersionOf,
  previewCommand,
  takeScreenshots,
  type EvidenceResult,
  type EvidenceSettings,
  type Screenshot,
} from './code/evidence';
export { callFigmaTool, FIGMA_TOOL, serveFigmaMcp } from './design/mcp-server';
export type { WorkQueue } from './tickets/actions';
export {
  detectStack,
  outsideSpecialty,
  type Specialty,
  type Stack,
  type StackFamily,
} from './code/stack';
export {
  checkRepoSetup,
  installHint,
  keysForStep,
  repoSetupFor,
  type SetupDeps,
} from './code/setup';
export type { RepoInfo, RootFiles } from './code/types';
export {
  engineering,
  FILLER,
  fillerIn,
  HOUSE_VOICE,
  personaBlock,
  workGuidance,
  type PersonaInput,
} from './voice';

export {
  listTasks,
  type Scorecard,
  type Task,
  type TaskPullRequest,
  type TaskState,
} from './tasks';
