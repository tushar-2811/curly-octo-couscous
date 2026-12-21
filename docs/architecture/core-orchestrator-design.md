# Core Orchestrator Design

Updated 21 Dec 2026 to match the code.

The first version of this document was approved on 23 Nov 2026, before the code existed. It
designed a TaskWorkflow per task, Claude Agent SDK sessions in VM sandboxes, an egress
proxy, consultations and approvals. The code took a simpler path. This version describes
what is built in Ontenure today, and marks what is still planned or was dropped. The earlier
design is in git history.

This is the main document of a set of four:

| Document                                                   | Covers                                                                                                                                       |
| ---------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------- |
| **core-orchestrator-design.md** (this file)                | Components, intake, which employee and which task, context, Temporal workflows, the coding agent, APIs, events, tables, guardrails, settings |
| [task-lifecycle.md](task-lifecycle.md)                     | Ticket work from request to pull request, several tasks per employee, failures and limits, the review loop, QA                               |
| [session-management.md](session-management.md)             | Agent threads, carrying work on after an answer or a review, what survives a failure                                                         |
| [human-collaboration-flow.md](human-collaboration-flow.md) | Questions to people and colleagues, how answers come back, follow-ups, why there are no approvals                                            |

## 0. Sources and labels

**Sources:** the code in this repository. The Word exports in `docs/` (PRD, Technical
architecture, Workflow diagrams, Service specifications, Execution plan, Architecture
review, Identity linking, Architecture refinement) are the original design. Short names
used below: PRD, TA, WD, SS, EP, AR, IL, REF.

**Labels used throughout:**

- **[Built]**: in the code today, with file names.
- **Planned, not built yet**: still intended.
- **Decided against**: the team chose not to build it. One line says why.

---

## 1. What the Core Orchestrator is

It is not a service. It is the Temporal workflows in `apps/worker/src/workflows/`, the loops
the worker runs next to them, and the engine code they call (`packages/engine`).

Principles that hold in the code:

- **Code owns the guardrails, the model owns the content.** Plain rules decide what an
  employee may do (`engine/src/decide.ts`, `tickets/actions.ts`, `code/work.ts`). Models
  classify, plan ticket actions, draft replies and write code within those rules.
- **One workflow per unit of work.** One MessageWorkflow per received message, one
  TicketWorkWorkflow per run of ticket work. Workflow ids make a duplicate start a no-op.
- **Every change is recorded.** `recordChange` (`packages/platform`) writes an audit entry
  and an outbox event in one transaction.
- **Persistent employee, short-lived work.** The employee, its accounts and its memory stay.
  Checkouts, containers and agent threads last one run.
- **No human approval.** AI employees act on their own. Automatic guardrails keep them safe
  (§19.5). People review pull requests in their normal code review.

Different from the design:

- There is no TaskWorkflow that decides "what next" for a task. Each message is decided on
  its own; ticket work runs start to finish in one activity.
- There is no `side_effects` ledger or broker layer. Repeats are prevented by workflow ids,
  unique rows (one decision per message, ticket actions once per message and step, one run
  per message and repository) and conditional updates.

---

## 2. Component view [Built]

```mermaid
flowchart TB
  subgraph EXT[External systems]
    GC[Google Chat and Gmail, via Pub/Sub]
    GD[Google Drive: evidence]
    JI[Jira]
    GH[GitHub or Bitbucket]
    FG[Figma]
    OA[OpenAI API]
    VY[Voyage AI]
    GA[Google Analytics]
  end

  subgraph DASH[dashboard process: Next.js]
    UI[Website and dashboard]
  end

  subgraph WEB[web process: Fastify]
    API[REST API /v1]
  end

  subgraph WRK[worker process]
    GR[Google runner: Chat and Gmail pull]
    TR[Ticket runner: Jira comment polling]
    RR[Review runner: pull request polling]
    SW[Sweep: stuck messages, colleague questions, facts]
    AF[Analytics forwarder]
    MW[MessageWorkflow]
    TW[TicketWorkWorkflow]
    OW[Onboarding, RepoSetup, Facts workflows]
    ENG[engine: process, tickets, code, memory, colleagues]
    CX[Codex agent in a temporary checkout]
  end

  DK[Docker on the worker host: install, checks, screenshots]
  TMP[(Temporal)]
  PG[(Postgres + pgvector)]

  UI --> API
  API -- start --> TMP
  GC --> GR
  JI --> TR
  GH --> RR
  GR & TR & RR & SW -- start --> TMP
  TMP <--> MW & TW & OW
  MW -- child --> TW
  MW & TW & OW --> ENG
  ENG --> CX
  ENG --> DK
  CX --> OA
  ENG --> OA & VY
  ENG --> GC & GD & JI & GH & FG
  AF --> GA
  API & ENG --- PG
```

### Component responsibilities

| Component           | Responsibility                                                                                                                                                    | Where                                                                 |
| ------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------- |
| web                 | REST API, sign-in, Google OAuth callback, dashboard data. Starts MessageWorkflows for test messages, OnboardingWorkflows and RepoSetupWorkflows                   | `apps/web/src`                                                        |
| Google runner       | Keeps each employee's Chat subscription and Gmail watch alive. Pulls events from one Pub/Sub subscription, stores the messages, starts a MessageWorkflow for each | `apps/worker/src/google-runner.ts`                                    |
| Ticket runner       | Polls recently updated Jira tickets for comments that name or @mention an AI employee. Stores them as messages                                                    | `apps/worker/src/ticket-runner.ts`, `engine/src/tickets/intake.ts`    |
| Review runner       | Polls open pull requests the employees opened. Queues a revision when reviewers have gone quiet                                                                   | `apps/worker/src/review-runner.ts`, `engine/src/code/reviews.ts`      |
| Sweep               | Restarts messages that were never processed or failed; reminds colleagues and follows up overdue questions; starts FactsWorkflows for quiet conversations         | `apps/worker/src/sweep.ts`, `worker.ts`                               |
| Analytics forwarder | Sends stored product events to Google Analytics 4                                                                                                                 | `apps/worker/src/analytics.ts`                                        |
| MessageWorkflow     | Decides and answers one message; starts any ticket work it queued                                                                                                 | `apps/worker/src/workflows/message.ts`                                |
| TicketWorkWorkflow  | Waits for the employee's work slot, runs one piece of ticket work (a change or a QA run), sends the update, starts QA follow-ups                                  | `apps/worker/src/workflows/work.ts`                                   |
| Engine              | Message processing, models, memory, channels, tickets, code work, designs, voice, colleagues, AI limits                                                           | `packages/engine/src`                                                 |
| Coding agent        | Codex (`@openai/codex-sdk`) behind the `CodeAgent` interface. Runs on the worker host in a temporary checkout, in Codex's own sandbox, with no network            | `engine/src/code/agent.ts`, `sandbox.ts`                              |
| Work containers     | Docker containers for install, checks, test databases, the app preview, Playwright screenshots and QA tests                                                       | `engine/src/code/container.ts`, `services.ts`, `evidence.ts`, `qa.ts` |
| Evidence in Drive   | Each run's screenshots, reports and QA results in a folder in the employee's own Google Drive, linked on the ticket                                               | `engine/src/google/drive.ts`, `code/evidence.ts`                      |
| egress              | Placeholder that reports health only                                                                                                                              | `apps/egress/src/server.ts`                                           |

Not built: the runtime tool API, the execution supervisor, admission control, the escalation
resolver and brokers. The egress credential proxy is planned, not built yet. Work
containers use a locked-down Docker network instead (`WORK_NETWORK`, `aiw-work` on the
server, firewall rules in `deploy/firewall.sh`).

---

## 3. How a message travels from Google Chat [Built]

```mermaid
sequenceDiagram
  autonumber
  actor PM
  participant GC as Google Chat
  participant PS as Workspace Events + Pub/Sub
  participant GR as worker: Google runner
  participant T as Temporal
  participant MW as MessageWorkflow message-{id}
  participant ENG as engine
  participant TW as TicketWorkWorkflow

  PM->>GC: "Nova, can you do PF-3106 and raise a PR?"
  GC->>PS: message.created (the employee's own subscription)
  GR->>PS: pull
  GR->>GR: store in inbound_messages (once per provider id)
  GR->>PS: acknowledge after storing
  GR->>T: start message-{messageId}
  T->>MW: run
  MW->>MW: wait for quiet (10 s Chat, 2 min email)
  MW->>ENG: standDownForNewer: a newer message from them? read with it, stop here
  MW->>ENG: processInboundMessage (with the messages merged into it)
  ENG->>ENG: addressing facts, AI allowance, classify, decide
  ENG-->>GC: "Looking into it…" (when slow lookups follow)
  ENG->>ENG: ticket actions: comment, move, assign, queue work
  ENG->>ENG: draft the reply with memory and evidence
  MW->>ENG: holdForNewer: they wrote again meanwhile? hold the reply
  MW->>GC: sendReplies
  MW->>TW: start child ticket-work-{sessionId} (abandoned on close)
```

- **Intake.** Chat and Gmail events from every company arrive on one Pub/Sub subscription.
  The worker pulls it as Ontenure's own service account (`ontenure-events`, Subscriber on
  that subscription only), never with an employee's sign-in, and each event is matched to
  its company and employee by its Chat subscription or mailbox. Nothing needs a public
  webhook URL. Jira comments are polled. The dashboard's
  inbox test message uses the `simulated` channel.
- **Acknowledgement.** There is no 10-second target. When the reply needs tickets or code,
  a short "Looking into it…" goes out first in Chat.
- **Classification.** One structured model call per message (`engine/src/classifier.ts`)
  returns the intent, whether it is addressed to the employee, urgency, the sources it
  needs and references (ticket keys, repositories). Facts from the channel can correct it.
  The rules in `decide.ts` then pick the action.
- **Bursts.** People write several short messages in a row. Each message waits for the
  sender to stop typing: 10 seconds in Chat, 2 minutes for email (`engine/src/bursts.ts`,
  a durable timer in the workflow). When the same person wrote again in the same
  conversation, the earlier message is merged into the newer one
  (`inbound_messages.merged_into`, decided as `ignore` with the reason) and the newer one is
  read as all of them together: one classification, one reply, at most one piece of work.
  When they write again while the reply is being written, and that message has not been read
  yet, the reply is held (`outbound_messages.status = 'held'`) and the newer message's reply
  covers both; ticket changes already made are listed for it, so they are not made twice.
- **Repeats.** The same text from the same person in the same conversation within 10
  minutes, already answered, is kept with no second reply (`repeatOf`). Short texts such as
  "yes" are never counted as repeats.
- **Copied only.** An email the employee is only in Cc on, not named in and not part of the
  thread is kept for memory, without a model call or a reply (`copiedOnly` in `facts.ts`).
- **Edits and deletions** of messages are not handled. Planned, not built yet.

---

## 4. Identifying the right AI employee and task

### 4.1 Which employee [Built]

Each AI employee has its own Google Workspace account, created by the company and linked
by OAuth. So the employee is known from where the message arrived:

| Source         | Employee                                           |
| -------------- | -------------------------------------------------- |
| Google Chat    | Whose Chat subscription delivered the event        |
| Gmail          | Whose mailbox received the email                   |
| Jira comment   | The AI employee named or @mentioned in the comment |
| Review comment | The employee that opened the pull request          |
| Dashboard test | The employee whose inbox page sent it              |

Addressing facts (`engine/src/facts.ts`) then say whether the message is for this employee:
a direct chat, an @mention, its name in the text, its own thread, To or Cc. Messages from
outside the organization are declined or ignored. Messages it is not addressed in are kept
for memory only.

Team-addressed work ("can someone take PF-3110?") is planned, not built yet.

### 4.2 Which task [Built]

There is no `tasks` table. A task is one employee, one repository and one ticket, derived
for the Tasks page (`engine/src/tasks.ts`). Messages reach work like this:

1. **An answer to a waiting run.** A message in the conversation where the work was asked,
   or a comment on its ticket, carries the newest waiting run on (`resumeTicketWork`).
2. **A ticket named in the message.** The ticket action plan acts only on tickets named in
   the conversation, never on tickets found by search.
3. **A ticket with an open pull request.** A new request for that ticket builds on the pull
   request's branch.
4. **No ticket.** The reply asks for one, and the request waits in
   `conversations.ticket_requests`. When someone names the ticket in that conversation, the
   work starts.

---

## 5. Context for replies and work [Built]

Context is gathered for each message or run, in memory. There are no context bundles and no
object storage.

| Source       | For replies                                                                                                                                                                                                                         | For ticket work                                                               |
| ------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------- |
| Conversation | The last 40 messages of the last day in the thread or conversation, with the employee's sent replies, framed as its conversation with real colleagues (`engine/src/context.ts`); also for classification and the ticket action plan | The request with the 12 latest lines of the conversation before it            |
| Current work | Its ticket work queued, running or waiting, and its open pull requests (`code/current.ts`), so a request it already has is answered as "already on it"                                                                              | Not used                                                                      |
| Memory       | Search over `knowledge.memory_items` with pgvector embeddings (Voyage) and words. Only items whose audience includes the readers. The top 5 also go to the ticket action plan                                                       | Not used                                                                      |
| Jira         | Tickets named in the conversation, read with the employee's own account (`tickets/evidence.ts`)                                                                                                                                     | The ticket text, read again at the start of each run                          |
| Code         | A read-only Codex run on a fresh checkout answers code questions (`code/questions.ts`)                                                                                                                                              | The agent reads the code in its checkout                                      |
| Figma        | Not used                                                                                                                                                                                                                            | A read-only Figma tool (an MCP server) when the employee's Figma is connected |
| Organization | People, teams and reporting lines (`org-chart.ts`)                                                                                                                                                                                  | Not used                                                                      |
| Persona      | House voice, role family, role, the employee's instructions (`voice/persona.ts`)                                                                                                                                                    | The same, plus the role kit's rules (`code/kits.ts`)                          |

Ticket, request and repository content is marked as data in prompts.

Planned, not built yet: versioned context bundles, live Jira tools for the agent, and
recording which context a run used.

---

## 6. Planning and execution lifecycle

Specified in [task-lifecycle.md](task-lifecycle.md). Summary of what is built:

```mermaid
flowchart LR
  Q[Queue: guardrails pass] --> C[Fresh checkout, own branch]
  C --> B[Install and baseline checks in containers]
  B --> X[Codex changes code]
  X --> K[Checks, no network]
  K -- fail, rounds left --> X
  K -- question --> W[Waiting: ask on the ticket and in chat]
  K -- pass --> R[Rules review and migration guard]
  R --> P[Commit, push, pull request]
  P --> E[Dev evidence, ticket to review, update]
  E --> V[Review watcher: revisions until merged or closed]
```

There is no separate plan run. Plan approval was decided against: AI employees act on their
own.

A QA engineer's run takes the same path up to the checks, then serves the app, writes and
runs Playwright tests in `.aiw-qa/`, and posts a QA report instead of a pull request. A
failed report goes back to the developer: an AI developer gets a fix run on its pull request,
and QA retests when it is pushed, at most 3 failed rounds (task-lifecycle §8).

## 7. New session versus carried-on work

Specified in [session-management.md](session-management.md). In one line:

> Every run starts a new Codex thread. Work carries on through the branch and the prompt: an
> answer or a review starts a new run that checks out the same branch with the earlier
> request, question and answer, or the review comments.

## 8. Multiple tasks per employee

Specified in [task-lifecycle.md §5](task-lifecycle.md):

- One TicketWorkWorkflow per run; one branch and one open pull request per ticket.
- `WORK_PER_DAY` runs per employee per day; one revision at a time per pull request.
- One run at a time per employee, oldest first. A queued run takes the employee's slot
  (`claimWorkSlot`, under a lock on the employee) or waits a minute and asks again. A run
  that hasn't moved for 90 minutes no longer holds the slot, nor does queued work older
  than a day. Asked while busy, the employee queues the request and says what it is working
  on. A run never starts beside other work: after a day of waiting the workflow continues
  as new and keeps waiting. (The old `ai_profiles.max_concurrency` setting was dropped in
  0038.)
- `ai_profiles.max_open_tasks` (default 6): tickets in progress per employee (runs queued,
  running or waiting, and open pull requests). A new ticket past it is refused with a reason;
  more work on a ticket it already has is not.

## 9. Questions to people and resuming work

Specified in [human-collaboration-flow.md](human-collaboration-flow.md):

- A run that needs an answer ends as `waiting`. The answer starts a new run.
- When it cannot answer a question, the employee may ask one colleague in a direct chat and
  pass the answer on.
- ConsultationWorkflows are not built.

---

## 10. Temporal coordination [Built]

### 10.1 Workflow catalogue

| Workflow             | Id                                                       | Started by                                                                | Lifetime                                   | Does                                                                                                     |
| -------------------- | -------------------------------------------------------- | ------------------------------------------------------------------------- | ------------------------------------------ | -------------------------------------------------------------------------------------------------------- |
| `messageWorkflow`    | `message-{messageId}`                                    | Google runner, ticket runner, web (test messages), sweep                  | Seconds to minutes                         | `processInboundMessage`, `sendReplies`, starts ticket work as children                                   |
| `ticketWorkWorkflow` | `ticket-work-{sessionId}`                                | MessageWorkflow (child, `ABANDON`), review runner, itself (QA follow-ups) | Minutes; waiting for the slot, up to a day | `claimWorkSlot`, `doTicketWork`, `sendReplies` for the update, then starts a QA fix or retest as a child |
| `repoSetupWorkflow`  | `repo-setup-{setupId}`                                   | web, when a repository is added, changed or checked again                 | Minutes                                    | `checkRepoSetup`: stack, install and checks in containers                                                |
| `onboardingWorkflow` | `onboarding-{memberId}`                                  | web (`signalWithStart`) when the Google account is linked                 | Up to 7 days idle                          | Signals `identityLinked`, `identityDisconnected`                                                         |
| `factsWorkflow`      | `facts-{employee}-{conversation hash}-{last message id}` | Sweep, for quiet conversations                                            | Minutes                                    | `extractFacts` into memory                                                                               |
| `pingWorkflow`       | any                                                      | `pnpm --filter @aiw/worker ping`                                          | Seconds                                    | End-to-end check                                                                                         |

Not built: TaskWorkflow, ExecutionWorkflow, ConsultationWorkflow, ProjectWorkflow,
TerminationWorkflow, MeetingWorkflow, RepoSyncWorkflow.

### 10.2 Signals, updates and queries

Only the OnboardingWorkflow has signals: `identityLinked` and `identityDisconnected`. There
are no updates or queries. The design's signal list (`instructionReceived`,
`reviewSubmitted`, `ciStatusChanged`, `cancel` and others) is not built. Review comments and
answers arrive as new workflows instead.

### 10.3 Task queues

One task queue, `wf` (`TEMPORAL_TASK_QUEUE`), for every workflow and activity. Separate
queues for model, connector and sandbox work are planned, not built yet.

### 10.4 Durability rules

Built:

- Workflow code is deterministic; all I/O is in activities.
- Retry policies per activity:

| Activity                | Start to close | Attempts | Notes                               |
| ----------------------- | -------------- | -------- | ----------------------------------- |
| `processInboundMessage` | 10 minutes     | 6        | Backoff 5 s to 2 min                |
| `sendReplies`           | 1 minute       | 8        | Backoff 3 s to 1 min                |
| `claimWorkSlot`         | 30 seconds     | 5        | Backoff from 5 s                    |
| `doTicketWork`          | 75 minutes     | 2        | Heartbeat every 20 s, timeout 2 min |
| `checkRepoSetup`        | 45 minutes     | 2        | Heartbeat timeout 2 min             |
| `extractFacts`          | 3 minutes      | 5        |                                     |
| `continueOnboarding`    | 30 seconds     | 10       |                                     |

- When a MessageWorkflow gives up, the message stays failed and the sweep may start it
  again later.
- In production the workflows are bundled at build time.

Workflows are short, so continue-as-new is not used. The TicketWorkWorkflow uses
`patched` for the work slot (`work-slot`) and QA follow-ups (`work-follow-ups`), so runs
started before those changes replay as before.

---

## 11. The coding agent and work containers [Built]

### 11.1 Layers

```mermaid
flowchart LR
  TW[TicketWorkWorkflow] -- activity --> W[engine: runTicketWork]
  W -- Sandbox --> SB[LocalSandbox: temporary checkout]
  W -- CodeAgent --> CX[CodexAgent: Codex SDK thread]
  CX -- MCP, optional --> FG[Figma MCP server]
  W -- WorkContainers --> DK[DockerContainers: install, checks, services, preview, screenshots]
  W -- CodeHostClient --> GH[GitHub or Bitbucket]
  W -- TicketWriter --> JI[Jira]
```

### 11.2 Interfaces

| Interface        | Methods                                                                                          | Implementation                    |
| ---------------- | ------------------------------------------------------------------------------------------------ | --------------------------------- |
| `Sandbox`        | `checkout(request)` → `Checkout` (`dir`, `home`, `commit`, `branch`, `cleanup`)                  | `LocalSandbox`                    |
| `CodeAgent`      | `ask(question)` → `CodeAnswer`; `startWork(setup)` → `WorkThread`; `startQa(setup)` → `QaThread` | `CodexAgent`                      |
| `WorkThread`     | `run(prompt, timeoutMs)` → `WorkTurn`                                                            | Codex thread                      |
| `WorkContainers` | `available()`, session setup, runs, services, running containers                                 | `DockerContainers`                |
| `CodeHostClient` | Pull requests, comments, state                                                                   | `GitHubClient`, `BitbucketClient` |

### 11.3 What the agent gets

- A working directory: the checkout. A private home folder outside it.
- Codex settings: `sandboxMode` `workspace-write` for work (`read-only` for questions),
  `approvalPolicy` `never`, no network, no web search.
- The model: `CODEX_MODEL`, or `OPENAI_MODEL` when empty.
- The prompt: the ticket, the request, the role's rules and the employee's instructions,
  the checks that will run, and the rules (no dependencies, no git, additive migrations,
  ask one question when unclear).
- Optionally the Figma tool, with the token given only to the MCP server process.
- For a QA run: the ticket, the request and what is tested (pull request or branch), and the
  rule to write Playwright tests in `.aiw-qa/` only. Its turn returns test cases and bugs
  (`QaThread`), not a change.

### 11.4 What the agent returns (`WorkTurn`)

| Field            | Meaning                                                        |
| ---------------- | -------------------------------------------------------------- |
| `summary`        | The change in plain words, for the pull request                |
| `done`           | False when it could not do the task                            |
| `question`       | What it needs to know, when not done                           |
| `files`          | Files it changed                                               |
| `pages`          | App pages where the change shows (frontend), for screenshots   |
| `api`            | Endpoints added or changed, with examples from tests (backend) |
| `model`, `usage` | Model and tokens                                               |

### 11.5 Runtime control protocol

Not built. There is no gRPC stream, no mid-run `Send` and no `Interrupt`. A run ends when
the agent's turn ends or its time limit passes.

**Decided against:** the Claude Agent SDK in a VM sandbox per execution. Ticket work uses
the Codex agent on the worker host, in its own sandbox, and runs the project's code in
Docker containers. Claude Code can be a second adapter behind `CodeAgent`.

---

## 12. API contracts

### 12.1 REST (web, `/v1`) [Built]

The organization comes from the signed-in member's session (`aiw_session` cookie), not from
the path. Errors are RFC 7807 problems with `request_id`.

| Area                 | Routes                                                                                                                                                                                                                                                                                                                  |
| -------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Health and meta      | `GET /healthz`, `GET /readyz`, `GET /v1/meta`                                                                                                                                                                                                                                                                           |
| Auth                 | `GET /v1/auth/methods`, `GET /v1/auth/google/start`, `GET /v1/oauth/google/callback`, `POST /v1/auth/dev-login` (local only), `POST /v1/auth/logout`, `GET /v1/me`                                                                                                                                                      |
| Beta                 | `POST /v1/beta/waitlist`                                                                                                                                                                                                                                                                                                |
| Organization         | `POST /v1/orgs`, `GET /v1/orgs/current`, `PATCH /v1/orgs/current`                                                                                                                                                                                                                                                       |
| People and structure | `GET/POST /v1/members`, `GET/PATCH /v1/members/:id`, `GET/POST /v1/org-units`, `PATCH/DELETE /v1/org-units/:id`                                                                                                                                                                                                         |
| AI employees         | `GET /v1/role-templates`, `GET/POST /v1/employees`, `GET/PATCH /v1/employees/:id`, `POST /v1/employees/:id/suspend`, `/resume`, `/terminate`, `PUT /v1/employees/:id/company-email`, `POST /v1/employees/:id/onboarding/continue`                                                                                       |
| Google account       | `POST /v1/employees/:id/identities/link-start` (also reconnects a linked account to add permissions such as Drive), `POST /v1/employees/:id/identities/:identityId/disconnect`                                                                                                                                          |
| Tools                | `GET /v1/integrations`, `PUT /v1/integrations/:kind`, `POST/PATCH/DELETE /v1/employees/:id/tools/:kind`, `POST /v1/employees/:id/tools/:kind/check`                                                                                                                                                                     |
| Repositories         | `GET /v1/employees/:id/repos/available`, `GET /v1/employees/:id/repos/:repo/branches`, `PUT /v1/employees/:id/repos`, `GET /v1/repo-setups`, `PATCH /v1/repo-setups/:id`, `POST /v1/repo-setups/:id/check`, `PUT /v1/repo-setups/:id/keys`, `PUT /v1/repo-setups/:id/keys/env`, `DELETE /v1/repo-setups/:id/keys/:name` |
| Inbox, memory, work  | `GET /v1/employees/:id/inbox`, `POST /v1/employees/:id/inbox/test`, `GET /v1/employees/:id/memory`, `POST /v1/employees/:id/memory/extract`, `GET /v1/employees/:id/work` (with each run's `evidence_url` and, for QA, a `qa` summary)                                                                                  |
| Tasks                | `GET /v1/tasks?days=7\|30\|90&employee_id=` (read-only list and scorecard)                                                                                                                                                                                                                                              |
| Audit                | `GET /v1/audit`, `GET /v1/audit/filters`                                                                                                                                                                                                                                                                                |
| Browser logs         | `POST /v1/client-logs`                                                                                                                                                                                                                                                                                                  |

The dashboard has one route of its own: `POST /api/waitlist`, used only when
`NEXT_PUBLIC_LANDING_ONLY=true` (the website on Vercel,
[deploy/README.md §10](../../deploy/README.md)). Otherwise it answers 404 and the form uses
`POST /v1/beta/waitlist`.

Planned, not built yet: task commands (cancel, reassign, retry, pause, resume), a task
timeline, SSE progress, answering a question from the dashboard. The approvals endpoint was
decided against.

### 12.2 Internal runtime tool API

Not built. The only tool the agent has is the read-only Figma tool, served by a local MCP
server that Codex starts.

---

## 13. Events and message flows

### 13.1 Outbox and product events [Built]

- `recordChange` writes an audit entry (`platform.audit_logs`, with a details hash) and an
  event in `platform.outbox_events` in one transaction. Nothing consumes the outbox yet.
  Planned, not built yet.
- Product events (`platform.product_events`, `packages/platform/src/events.ts`) record
  product use with ids only. The worker forwards them to Google Analytics 4 when it is set
  up. See [docs/analytics.md](../analytics.md).

The design's event catalogue (TaskCreated, ConsultationRequested, ApprovalDecided and
others) is not built.

### 13.2 Message routing [Built]

The classifier's intent and the rules in `decide.ts` pick one action per message:
`ignore`, `remember`, `reply`, `acknowledge`, `decline` or `needs_review`.

| Situation                                 | Action                                                                   |
| ----------------------------------------- | ------------------------------------------------------------------------ |
| The employee's own message                | `ignore`                                                                 |
| Merged into a newer message from them     | `ignore`; the newer message answers for both                             |
| The same text again, answered already     | `remember`, no model call                                                |
| An email it is only copied on             | `remember`, no model call                                                |
| From outside the organization             | `decline` if addressed to it, else `ignore`                              |
| No classification (model off or failed)   | `reply` asking to clarify if addressed, else `remember`                  |
| Not addressed to it, or not clearly       | `remember`                                                               |
| Confidence below 0.6, or intent `unclear` | `reply` asking to clarify                                                |
| `social`                                  | Short `reply`, or `remember`                                             |
| `fyi`                                     | `remember`                                                               |
| `feedback`                                | `reply`, using memory                                                    |
| `work_request` naming a ticket            | `reply` after ticket actions ("Looking into it…" first)                  |
| `work_request` without a ticket           | `reply` asking for the ticket; the request waits                         |
| `question`, `status_check`                | `reply` with the sources it needs; code questions go to the coding agent |

Other fixed rules: an answer from a colleague to its question is passed on, not replied to.
It replies to another AI employee at most once an hour. When the organization is paused or
over its token limit, messages are decided without the model.

---

## 14. Database entities [Built]

Postgres 18 with pgvector. Migrations `0001` to `0039` in `packages/db/src/migrations`. One
schema per module. Row-level security limits every query to one organization:
`withTenant(db, orgId, fn)` sets `app.org_id` for the transaction; `asApp` is for
cross-organization jobs (sweeps, pollers).

| Schema                               | Tables                                                                                                                                                                                                                                                                  |
| ------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `workforce`                          | `organizations` (with `settings`, `ai_paused_at`, `ai_paused_reason`, `monthly_token_limit`), `members`, `org_units`, `reporting_lines`, `ai_profiles`, `external_identities`, `oauth_link_requests`, `integrations`, `employee_tools`, `employee_repos`, `repo_setups` |
| `conversations`                      | `inbound_messages`, `message_decisions`, `outbound_messages`, `chat_subscriptions`, `gmail_mailboxes`, `people_accounts`, `ticket_actions`, `ticket_cursors`, `ticket_requests`, `code_sessions`, `pull_requests`, `colleague_questions`                                |
| `knowledge`                          | `memory_items`, `memory_sources`, `space_members`, `conversation_digests`                                                                                                                                                                                               |
| `platform`                           | `audit_logs`, `outbox_events`, `secrets`, `beta_waitlist`, `beta_access`, `product_events`                                                                                                                                                                              |
| `access`                             | Created in `0005` and dropped in `0006`. Empty                                                                                                                                                                                                                          |
| `work`, `orchestration`, `execution` | Created in `0001`. Empty                                                                                                                                                                                                                                                |

Columns added since 0033: `colleague_questions.reminder_outbound_id` and `reminded_at`
(0034), `code_sessions.qa_report` (0035), `code_sessions.evidence_url` (0036) and
`code_sessions.qa_for` (0037), `inbound_messages.merged_into` and the `held` reply status (0039). Dropped: `ai_profiles.max_concurrency` (0038).

None of the design's orchestration tables exist: `tasks`, `task_links`, `approvals`,
`side_effects`, `executions`, `agent_sessions`, `task_workspaces`, `repositories`,
`consultations`, `pending_questions`, `task_outcomes`. `members.onboarding_checks` exists but
is not written.

---

## 15. Failure handling (summary)

The full table is in [task-lifecycle.md §6](task-lifecycle.md). What the code guarantees:

1. **No lost message.** Pub/Sub events are acknowledged only after the message is stored.
   Messages are stored once per provider id. The sweep restarts messages that were never
   processed or failed.
2. **No double work.** Workflow ids are derived from the message or run. A retried run that
   already finished reports its result instead of running again. Ticket actions are
   recorded once per message and step.
3. **No silent failure.** A run that cannot finish says so on the ticket and in the
   conversation, with the reason. Pollers record their errors (`ticket_cursors.last_error`,
   `pull_requests.error`) for the dashboard.

Not guaranteed: every waiting state has a timer. Ticket work waiting for an answer has none.

---

## 16. Contradictions in the original documentation

The register C-1 to C-24 was resolved in the 23 Nov 2026 design. Most items concern parts
that were not built. Where they touch the code:

| ID   | Topic                 | Where it stands                                                                                                                       |
| ---- | --------------------- | ------------------------------------------------------------------------------------------------------------------------------------- |
| C-1  | Identity table names  | The code uses `members`, `ai_profiles`, `external_identities`                                                                         |
| C-2  | Capacity unit         | One running run per employee, and tickets in progress (`max_open_tasks`), both enforced                                               |
| C-6  | Who pushes the branch | The engine commits and pushes after the checks pass. The agent cannot use git (`.git` is read-only in its sandbox) and has no network |
| C-8  | Policy engine         | No Cedar. Plain rules in code                                                                                                         |
| C-12 | Settings storage      | `organizations.settings` and `members.onboarding_checks` are JSONB columns; `org_units` has no settings column                        |
| C-22 | Review loop           | Built as a poller with a quiet window and a revision limit (task-lifecycle §7)                                                        |

The other items (task states, consultations, sessions, signals, the runtime tool API, the
supervisor, plan approval) do not apply: those parts were not built. QA was built without a
QA task state: a QA engineer is an employee whose runs test instead of change code.

---

## 17. Decisions from 23 Nov 2026, and where they stand

| #    | Decision                                             | Status today                                                                                                                |
| ---- | ---------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------- |
| D-1  | Contradiction resolutions                            | See §16                                                                                                                     |
| D-2  | Capacity: one run at a time, `max_open_tasks` 6      | Built: runs wait their turn, oldest first; new tickets past the open limit are refused                                      |
| D-3  | Only the orchestrator publishes code                 | Built: the engine commits, pushes and opens the pull request. The agent has no git and no network                           |
| D-4  | Every question is a consultation; approvals separate | Not built. Questions use simpler paths. Approvals decided against: AI employees act on their own                            |
| D-5  | Task state machine                                   | Not built. Task states are derived for the Tasks page                                                                       |
| D-6  | Completion criteria                                  | Not built. A run is done when its pull request is opened or updated; merge and close are recorded                           |
| D-7  | Plan approval for sensitive repositories             | Decided against: no human approval step                                                                                     |
| D-8  | Session resume policy                                | Not built: threads end with their run                                                                                       |
| D-9  | Review loop limits                                   | Built differently: `REVIEW_QUIET_MINUTES` 2, `REVIEW_MAX_REVISIONS` 5, any person's comments count                          |
| D-10 | Retry and timeout policies                           | Built differently: see task-lifecycle §6                                                                                    |
| D-11 | Correlation threshold 0.75                           | Not built. The classifier's confidence floor is 0.6; the ticket action plan's is 0.7                                        |
| D-12 | Contact policy                                       | Built as fixed limits for colleague questions: 3 open, 5 per colleague per day, a reminder after 2 hours, 4 hours to answer |
| D-13 | Versioned JSONB settings                             | The `settings` document shape exists on `organizations`. Not used for policies                                              |
| D-14 | Phase 0 spikes S3 and S6                             | Not run: no runtime stream or tool API                                                                                      |
| D-15 | Hand-back threshold 0.6                              | Not built. The agent says `done = false` and asks                                                                           |

---

## 18. Configuration model [Built]

### 18.1 Where settings live

| Scope        | Settings                                                                                                            | Set with                                  |
| ------------ | ------------------------------------------------------------------------------------------------------------------- | ----------------------------------------- |
| Platform     | Environment variables, validated with Zod (`packages/config`, `apps/*/src/config.ts`)                               | `.env`, `deploy/.env`                     |
| Organization | `ai_paused_at`, `ai_paused_reason`, `monthly_token_limit`                                                           | `pnpm beta pause`, `resume`, `limit`      |
| Organization | Tools (`workforce.integrations`): Jira site, Git host, Figma                                                        | Dashboard, an employee's Tools tab        |
| Employee     | Instructions, title, open task limit (`max_open_tasks`), repositories, and per tool `can_act` and `answer_comments` | Dashboard, the employee's page            |
| Repository   | Branch, install and check overrides, keys (stored encrypted)                                                        | Dashboard, an employee's Repositories tab |

Main environment settings for the AI work:

| Setting                       | Default                             | Does                                            |
| ----------------------------- | ----------------------------------- | ----------------------------------------------- |
| `OPENAI_MODEL`                | `gpt-6-luna`                        | Classifier, replies, ticket plans, facts        |
| `CODEX_MODEL`                 | empty: `OPENAI_MODEL`               | The coding agent                                |
| `VOYAGE_MODEL`                | `voyage-4`                          | Memory embeddings                               |
| `CODE_AGENT`                  | `codex`                             | `off` turns code questions and work off         |
| `CODE_SESSION_SECONDS`        | 240                                 | Time limit per code question                    |
| `CODE_SESSIONS_PER_DAY`       | 30                                  | Code questions per employee per day             |
| `WORK_SANDBOX`                | `docker`                            | `off` turns ticket work off                     |
| `WORK_SESSION_MINUTES`        | 40                                  | Time limit per run                              |
| `WORK_STEP_MINUTES`           | 15                                  | Time limit for install and each check           |
| `WORK_MAX_ROUNDS`             | 3                                   | Check-fix rounds                                |
| `WORK_PER_DAY`                | 5                                   | Runs per employee per day                       |
| `WORK_CPUS`, `WORK_MEMORY_MB` | 2, 4096                             | Limits per container                            |
| `WORK_NETWORK`                | `bridge` (`aiw-work` on the server) | Network for installing dependencies             |
| `EVIDENCE_IMAGE`              | Playwright `v1.49.1-noble`          | Screenshots; `off` turns them off               |
| `REVIEW_POLL_SECONDS`         | 60                                  | Pull request polling                            |
| `REVIEW_QUIET_MINUTES`        | 2                                   | Quiet time before a revision                    |
| `REVIEW_MAX_REVISIONS`        | 5                                   | Revisions per pull request; 0 turns reviews off |
| `TICKET_ACTIONS_PER_HOUR`     | 20                                  | Ticket changes per employee per hour            |
| `TICKET_POLL_SECONDS`         | 60                                  | Jira comment polling                            |
| `MESSAGE_SWEEP_SECONDS`       | 120                                 | Sweep interval                                  |
| `FACT_QUIET_MINUTES`          | 10                                  | Quiet time before facts are extracted           |

Planned, not built yet: per-organization, per-team and per-repository policies with a
resolution order, and pinning settings when work starts.

### 18.2 Versioned JSONB settings

`organizations.settings` holds a document with `schema`, `revision`, `updatedAt`,
`updatedBy` and `value` (`SettingsDocument` in `packages/db/src/schema.ts`). Policies are not
stored in it yet.

---

## 19. Invariants

### 19.1 Lifecycles [Built]

| Entity                      | Lives in                                                                    | Lifetime       | Ends when                                  |
| --------------------------- | --------------------------------------------------------------------------- | -------------- | ------------------------------------------ |
| **AI employee**             | `members`, `ai_profiles`, `external_identities`, `employee_tools`, memory   | Months         | Terminated (its Google tokens are revoked) |
| **Task** (derived)          | `code_sessions` and `pull_requests` for one employee, repository and ticket | Hours to weeks | Its pull request is merged or closed       |
| **Run**                     | One `code_sessions` row and one TicketWorkWorkflow                          | Minutes        | Done, failed or waiting                    |
| **Agent thread**            | Codex, in the run's private folder                                          | One run        | The run ends; the folder is deleted        |
| **Checkout and containers** | A temporary folder and Docker containers and volumes                        | One run        | The run ends                               |

AI employee states (`workforce/src/lifecycle.ts`): `draft` → `external_identity_pending` →
`identity_connected` → `integrations_pending` → `permissions_configured` →
`environment_ready` → `active`, with `onboarding_failed`, `suspended` and `terminated`.
Onboarding stops at `permissions_configured` once the required tools are connected; the
employee works from there. Suspension is an admin action only. It does not stop work
already queued or running, and Chat and email still reach the employee; Jira comment intake
and colleague reminders skip a suspended employee.
Every change goes through `transition`, which refuses moves the diagram does not allow and
writes an audit entry.

### 19.2 Platform tools reach the right workflow

Not built: there are no platform tools. The design's checks for this path (execution JWT,
mTLS from egress, `callId` idempotency) do not apply.

### 19.3 Waiting states and their timers [Built]

| Wait                                   | Timer                              | What happens then                                 |
| -------------------------------------- | ---------------------------------- | ------------------------------------------------- |
| A message not yet processed, or failed | Sweep every 120 s                  | Its MessageWorkflow is started again              |
| Reviewers still commenting             | `REVIEW_QUIET_MINUTES`             | A revision is queued                              |
| A colleague question                   | 2 hours                            | One reminder to the colleague in the same chat    |
| A colleague question                   | 4 hours                            | The person waiting is told; the question closes   |
| Ticket work waiting for the slot       | Every minute, at most a day        | It runs when the employee's other work ends       |
| A quiet conversation                   | `FACT_QUIET_MINUTES`               | Facts are extracted                               |
| Onboarding with nothing to do          | 7 days                             | The workflow ends; the next link starts a new one |
| Ticket work waiting for an answer      | None                               | It waits until someone answers                    |
| A work request without a ticket        | None                               | It waits until someone names the ticket           |
| An open pull request                   | Polled every `REVIEW_POLL_SECONDS` | Merged or closed: recorded, no longer watched     |

### 19.4 Three failure cases [Built]

|                         | **Worker restart**                            | **The agent asks a question**                      | **Docker stops**                                      |
| ----------------------- | --------------------------------------------- | -------------------------------------------------- | ----------------------------------------------------- |
| Detected by             | Activity heartbeat timeout (2 min)            | `done = false` in the agent's turn                 | A container step fails as unavailable                 |
| Checkout and containers | Lost with the process                         | Deleted                                            | Deleted                                               |
| Run status              | Still `running`; the activity is retried once | `waiting`                                          | `failed`                                              |
| Recovery                | The run starts over from a fresh checkout     | An answer starts a new run that carries it on      | People ask again once Docker runs                     |
| People see              | Nothing, unless the retry also fails          | The question on the ticket and in the conversation | Why it stopped, on the ticket and in the conversation |

### 19.5 Who makes external changes [Built]

| Change                                     | Made by                                                                      | The agent may only             |
| ------------------------------------------ | ---------------------------------------------------------------------------- | ------------------------------ |
| Chat messages and emails                   | `sendReplies` through the channel senders (`channels/delivery.ts`)           | —                              |
| Ticket comments, moves, assignment         | `runTicketActions` and `runTicketWork`, with the employee's own Jira account | —                              |
| Commits, pushes, pull requests, PR replies | `runTicketWork`, with the employee's own code host account                   | Change files in its checkout   |
| Screenshots and reports on the ticket      | `runTicketWork`                                                              | Name the pages and API changes |
| Evidence folders in Google Drive           | `runTicketWork`, with the employee's own Google account (`drive.file`)       | —                              |
| QA report, sending a ticket back           | `runQaWork` and `sendBack`, with the QA engineer's Jira account              | Write tests in `.aiw-qa/`      |

Guardrails, all automatic:

1. **The agent has no credentials and no network.** The checkout is made by our code and the
   credential removed before the agent starts. Codex runs with no network and `.git`
   read-only. The Figma token goes only to the MCP server.
2. **Project code runs in containers.** No secrets from the worker, no network for checks,
   an unprivileged user, all capabilities dropped, CPU, memory and process limits. Keys are
   mounted read-only only for their steps. On the server, the install network cannot reach
   the server, its database, private networks or the cloud metadata address.
3. **Rules review before every push.** No secrets, CI settings, environment files or links;
   at most 40 files and 2,000 lines. A migration guard refuses migrations that could lose
   data.
4. **Never merges, never overwrites.** Its own branch only. Revisions push without force.
   People review and merge.
5. **Per-employee switches.** Admins choose each employee's repositories and, per tool,
   `can_act` and `answer_comments`. Ticket actions only on tickets named in the
   conversation, in allowed projects, for people in the organization.
6. **Rate limits.** `TICKET_ACTIONS_PER_HOUR`, `WORK_PER_DAY`, `CODE_SESSIONS_PER_DAY`,
   `REVIEW_MAX_REVISIONS`, colleague question limits, one reply an hour to another AI
   employee. One run at a time per employee and `max_open_tasks` tickets in progress. At
   most 3 failed QA rounds on a branch (`MAX_QA_ROUNDS`) before the product managers decide.
7. **Organization limits.** A pause switch and a monthly token limit (`aiAllowance`,
   `engine/src/allowance.ts`), checked before each message's model calls and each run.
8. **Audit.** Every change writes `platform.audit_logs`. The Audit page searches them.
9. **Module boundaries.** Lint rules stop packages importing apps, and the dashboard
   importing the database or backend code.

---

## 20. Unresolved decisions from 23 Nov 2026

| #    | Decision                                                   | Where it stands                                                                                    |
| ---- | ---------------------------------------------------------- | -------------------------------------------------------------------------------------------------- |
| U-1  | Identity: the employee's own account (B) or a Chat app (A) | Settled: B. The company creates a Google Workspace account; Ontenure links it by OAuth             |
| U-2  | Interactive Chat cards from a user account                 | Not used. Plain text only                                                                          |
| U-3  | Draft pull request when tests still fail                   | Settled differently: no pull request when checks fail after the last round                         |
| U-4  | Branch and pull request on cancel                          | Open: there is no cancel                                                                           |
| U-5  | Change requests from non-owners                            | Settled differently: any person's review comments count                                            |
| U-6  | Approval of learnings                                      | Settled: no approval. Facts are extracted automatically and shown on the Memory page               |
| U-7  | Checkpoint retention                                       | Does not apply: no checkpoints                                                                     |
| U-8  | Brief cadence                                              | Does not apply: no brief                                                                           |
| U-9  | Warm wait for quick answers                                | Does not apply                                                                                     |
| U-10 | Safe default when a question expires                       | Open. Colleague questions close after 4 hours; ticket work waits with no limit                     |
| U-11 | Who may answer decision questions                          | Settled differently: any member's message in the right place carries the work on                   |
| U-12 | Per-member DM preference                                   | Open                                                                                               |
| U-13 | Unprompted progress updates                                | Open: none are sent during a run                                                                   |
| U-14 | Re-run CI for unrelated failures                           | Does not apply: CI status is not read. Checks that already fail before the change are not required |
| U-15 | Retention of raw chat messages                             | Open                                                                                               |
| U-16 | REF open questions                                         | Open                                                                                               |
| U-17 | Team-addressed work                                        | Open. Planned, not built yet                                                                       |

## 21. Remaining contradictions after synchronization

| #   | Contradiction                             | Where it stands                                  |
| --- | ----------------------------------------- | ------------------------------------------------ |
| R-1 | Phase 0 spike conditions                  | Does not apply                                   |
| R-2 | Email: Phase 3 or Phase 5                 | Built: each employee reads and answers its Gmail |
| R-3 | Standups                                  | Not built                                        |
| R-4 | Calendar and meetings                     | Not built                                        |
| R-5 | The Architecture review tab is historical | Unchanged                                        |

---

## 22. Consolidated diagrams

### 22.1 End-to-end architecture [Built]

```mermaid
flowchart TB
  subgraph PEOPLE[People]
    PM[PMs and engineers in Chat, Gmail, Jira, Git]
    ADM[Admins in the dashboard]
  end

  subgraph EXT[External systems]
    GW[Google Workspace: Chat, Gmail, Drive, Pub/Sub]
    JI[Jira]
    GH[GitHub or Bitbucket]
    FG[Figma]
    OA[OpenAI]
    VY[Voyage AI]
    GA[Google Analytics 4]
  end

  subgraph SERVER[One server, Docker Compose, behind a Cloudflare Tunnel]
    CF[cloudflared]
    DASH[dashboard: Next.js]
    WEB[web: REST API]
    subgraph WRK[worker]
      LOOPS[Google, ticket and review runners, sweep, analytics forwarder]
      WF[Message, TicketWork, RepoSetup, Onboarding, Facts workflows]
      CX[Codex agent in temporary checkouts]
    end
    TMP[(Temporal dev server)]
    PG[(Postgres + pgvector)]
    DK[Docker work containers on aiw-work]
  end

  ADM --> CF --> DASH --> WEB
  PM --> GW & JI & GH
  WEB --> TMP & PG
  GW --> LOOPS
  JI --> LOOPS
  GH --> LOOPS
  LOOPS --> TMP
  TMP --> WF
  WF --> CX
  WF --> DK
  WF --> GW & JI & GH & FG
  CX --> OA
  WF --> OA & VY
  WF --- PG
  LOOPS --> GA
```

The worker mounts the host's Docker socket to start work containers. Backups go to
Cloudflare R2. See [deploy/README.md](../../deploy/README.md).

### 22.2 Ticket work, end to end [Built]

```mermaid
sequenceDiagram
  autonumber
  actor PM
  actor REV as Reviewer
  participant MW as MessageWorkflow
  participant TW as TicketWorkWorkflow
  participant CX as Codex
  participant DK as Docker
  participant GH as GitHub
  participant JI as Jira
  participant RR as Review runner

  PM->>MW: "Nova, do PF-3106" (Chat)
  MW->>MW: classify, decide, ticket actions, queue work
  MW-->>PM: reply
  MW->>TW: start child
  TW->>DK: install, baseline checks
  TW->>CX: work prompt
  CX-->>TW: done = false, question
  TW->>JI: question on the ticket
  TW-->>PM: question in the chat
  Note over TW: run waiting: nothing running
  PM->>MW: answer in the chat
  MW->>TW: start a new run that continues it
  TW->>CX: request, question and answer
  CX-->>TW: change
  TW->>DK: checks pass
  TW->>GH: commit, push, open pull request
  TW->>JI: dev evidence, move to review, comment
  TW-->>PM: pull request link
  REV->>GH: review comments
  RR->>GH: poll; reviewers quiet
  RR->>TW: start a revision run
  TW->>GH: push, reply on the pull request
  REV->>GH: approve and merge
  RR->>GH: poll: merged, stop watching
```
