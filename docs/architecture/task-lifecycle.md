# Task Lifecycle

Updated 21 Dec 2026 to match the code.

Part of the Core Orchestrator design set. The first version of this document (approved
23 Nov 2026) was a design written before the code. This version describes what is built.
Where the design planned something that is not built, it says "Planned, not built yet".
Where the team decided against it, it says so. Labels are explained in
[core-orchestrator-design.md §0](core-orchestrator-design.md).

**Covers:**

- How a request for ticket work becomes a pull request.
- Several pieces of work for one employee.
- Failures, retries and time limits.
- The pull request review loop.
- The QA engineer: testing a ticket, sending failed work back, evidence in Google Drive.

---

## 1. Principles

What holds in the code:

- **A task is a ticket.** An employee works only from a Jira ticket. Its branch is named after
  the ticket (`feature/PF-12-nova`). A request without a ticket gets a reply asking for one
  (`conversations.ticket_requests`).
- **Each run is recorded.** Every piece of ticket work is one row in
  `conversations.code_sessions` (`kind = 'change'`). It runs in one Temporal workflow,
  `ticket-work-{sessionId}`, so it never runs twice at once.
- **Waiting costs nothing.** A run that needs an answer ends with status `waiting`. No
  checkout, container or agent stays alive while people answer.
- **No person approves the work.** The employee opens the pull request on its own. Automatic
  guardrails keep it safe (§5). People review the pull request in their normal code review
  and merge it themselves. The employee never merges.
- **Ask rather than guess.** When the ticket is unclear, the agent changes nothing and asks one
  question.

Not built: "finish before start" priority classes, and an exit timer on every waiting state.
Planned, not built yet.

---

## 2. Task states

### 2.1 What exists [Built]

There is no `tasks` table and no task state machine. The Tasks page (`/tasks`,
`GET /v1/tasks`, `packages/engine/src/tasks.ts`) derives tasks when it is read. One task is
one employee, one repository and one ticket. Its state comes from the newest run and the
newest pull request:

| State       | Meaning                                             | Comes from                                                        |
| ----------- | --------------------------------------------------- | ----------------------------------------------------------------- |
| `working`   | A run is queued or running                          | Latest `code_sessions.status` is `queued`, `running` or `resumed` |
| `waiting`   | The agent asked a question and waits for the answer | Latest status is `waiting`                                        |
| `in_review` | Its pull request is open                            | Latest `pull_requests.state` is `open`                            |
| `merged`    | Its pull request was merged                         | `pull_requests.state = 'merged'`                                  |
| `closed`    | Its pull request was closed without merging         | `pull_requests.state = 'closed'`                                  |
| `failed`    | The last run stopped without a pull request         | Latest status is `failed`                                         |
| `done`      | The last run finished                               | Latest status is `done`, no pull request found                    |

The page also shows a scorecard: pull requests opened, merged and closed, acceptance rate,
revisions per merged pull request, median hours to merge, runs and why they failed.

A QA engineer's runs are tasks too. It opens no pull request, so a finished QA run shows as
`done` (or `failed`); the verdict is on the employee's Work tab. A developer's fix run after
failed QA updates its pull request, so it counts as a revision.

### 2.2 Run statuses

`code_sessions.status` is one of `queued`, `running`, `waiting`, `resumed`, `done`, `failed`.
`resumed` marks a waiting run whose answer arrived; the run that carries on is a new row
linked by `continues` and `continued_by`.

```mermaid
stateDiagram-v2
  [*] --> queued: ticket action "work", a review comment, an answer, a QA fix or retest
  queued --> running: TicketWorkWorkflow starts
  running --> done: pull request opened or updated
  running --> waiting: the agent asked a question
  running --> failed: could not finish, limits, setup missing
  waiting --> resumed: an answer arrived
  resumed --> [*]: a new queued run carries on
  done --> [*]
  failed --> [*]
```

### 2.3 The planned states

The design's 14 states (`requested`, `checking_readiness`, `clarifying`, `queued`,
`planning`, `awaiting_approval`, `building`, `in_review`, `in_qa`, `done`, `paused`,
`blocked`, `handed_back`, `cancelled`) are not built. `awaiting_approval` was dropped:
AI employees act on their own, with automatic guardrails, and no approval step.

---

## 3. The lifecycle, phase by phase

### 3.1 End-to-end sequence [Built]

PF-3106 asked for in Google Chat, one review round:

```mermaid
sequenceDiagram
  autonumber
  actor PM
  actor REV as Reviewer
  participant MW as MessageWorkflow
  participant ENG as engine (process, ticket actions)
  participant TW as TicketWorkWorkflow
  participant CX as Codex (worker host)
  participant DK as Docker containers
  participant GH as GitHub or Bitbucket
  participant JI as Jira
  participant RR as Review watcher

  PM->>MW: "Nova, can you do PF-3106?"
  MW->>ENG: processInboundMessage: classify, decide, plan ticket actions
  ENG->>ENG: queue work (code_sessions row, status queued)
  ENG-->>PM: reply ("On it…", what it did on the ticket)
  MW->>TW: start child ticket-work-{sessionId}
  TW->>DK: fresh checkout, install, checks before the change
  TW->>CX: work prompt (ticket, request, role rules)
  CX-->>TW: summary, files, done, question
  TW->>DK: checks with no network (up to WORK_MAX_ROUNDS rounds)
  TW->>TW: rules review of the change, migration guard
  TW->>GH: commit as the employee, push its branch, open the pull request
  TW->>JI: dev evidence, move to review, comment @mentioning people
  TW-->>PM: update in the chat with the link
  REV->>GH: review comments
  RR->>GH: poll, reviewers quiet for REVIEW_QUIET_MINUTES
  RR->>TW: start ticket-work-{revisionId}
  TW->>CX: revision prompt on the pull request's branch
  TW->>GH: push (no force), reply on the pull request
  REV->>GH: approve, merge
  RR->>GH: poll: merged, stop watching
```

### 3.2 Phase details

| Phase                 | What happens                                                                                                                                                                                                                                                                                 | Where                                                 |
| --------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------- |
| **Acknowledge**       | When the reply needs slow lookups (tickets, code), a short "Looking into it…" goes out first, then the reply                                                                                                                                                                                 | `engine/src/process.ts`, `decide.ts`                  |
| **Ticket actions**    | A model call plans up to 4 actions on up to 3 named tickets: `comment`, `transition`, `assign_to_me`, `work`. Below confidence 0.7 it asks instead. Each action is stored once per message and step in `conversations.ticket_actions`                                                        | `engine/src/tickets/actions.ts`                       |
| **Queue**             | `queueTicketWork` refuses with a reason when Docker is down, no code host account is linked, the repository is unknown or its setup check has not passed, the employee is at `WORK_PER_DAY`, or a new ticket would pass `max_open_tasks`. Otherwise it queues; the run waits its turn (§5.2) | `engine/src/code/work.ts`                             |
| **Checkout**          | A fresh checkout of the repository in a temporary folder, made with the employee's own GitHub or Bitbucket account. The credential is removed before the agent starts. A new branch from the organization's branch, or the open pull request's branch                                        | `code/sandbox.ts`, `code/git.ts`                      |
| **Baseline**          | Dependencies install in a container (the only step with network, on `WORK_NETWORK`). The checks run once before any change. A check that already fails is reported, not required. Test databases (Postgres, Redis…) start next to the checks                                                 | `code/container.ts`, `code/services.ts`               |
| **Change**            | The Codex agent changes files in the checkout (its sandbox: workspace write, no network, `.git` read-only). It may read Figma through an MCP tool when the employee has Figma connected                                                                                                      | `code/agent.ts`, `design/mcp-server.ts`               |
| **Checks and rounds** | The checks run in containers with no network and no secrets. Failures go back to the agent, up to `WORK_MAX_ROUNDS` (default 3). The migration guard sends back migrations that could lose data                                                                                              | `code/work.ts`, `code/migrations.ts`                  |
| **Review rules**      | Before commit: no secrets, CI settings, environment files or links; at most 40 files and 2,000 changed lines                                                                                                                                                                                 | `code/git.ts` (`reviewChanges`)                       |
| **Publish**           | The engine commits as the employee and pushes its own branch. It opens a pull request into the branch it started from. It never merges                                                                                                                                                       | `code/work.ts`, `code/github.ts`, `code/bitbucket.ts` |
| **Dev evidence**      | Frontend: the app runs in a container and a Playwright container takes screenshots of the pages the agent named. Backend: a report of checks, tests and API changes. Kept in the employee's Google Drive and linked on the Jira ticket (§8.4). A failure here never fails the work           | `code/evidence.ts`, `code/kits.ts`, `code/notify.ts`  |
| **Tell**              | The ticket moves to a "Code Review" (or "Review") status if the workflow offers one. A comment @mentions the requester and the people on the ticket. The conversation that asked gets an update with the link                                                                                | `code/work.ts` (`moveToReview`, `tell`)               |

Planned, not built yet: a readiness check, a separate read-only plan run, context bundles,
and a completion step that writes learnings and an outcome record. Plan approval was
dropped (no human approval step).

### 3.3 How the workflow reads a run's result [Built]

The agent returns a `WorkTurn`: `summary`, `done`, `question`, `files`, `pages`, `api`.

| Result                                 | Next step                                                                                           |
| -------------------------------------- | --------------------------------------------------------------------------------------------------- |
| `done = true`, checks pass             | Review rules, then publish                                                                          |
| `done = true`, checks fail             | Back to the agent with the failures, until `WORK_MAX_ROUNDS`                                        |
| Checks still fail after the last round | `failed`; the ticket and the chat say what was tried                                                |
| `done = false` with a question         | `waiting`; the question goes on the ticket and in the chat (and on the pull request for a revision) |
| Out of time (`WORK_SESSION_MINUTES`)   | `failed` with "I ran out of time" and what was tried                                                |
| Review rules find a problem            | `failed`; nothing is pushed                                                                         |

There is no confidence score and no hand-back threshold.

---

## 4. Execution lifecycle (inside a run)

There is no ExecutionWorkflow, sandbox provider or supervisor. One activity, `doTicketWork`
(`apps/worker/src/activities/index.ts`), runs the whole piece of work:

- It heartbeats every 20 seconds. The heartbeat timeout is 2 minutes.
- The activity may take 75 minutes and is tried at most twice.
- `WORK_SESSION_MINUTES` (default 40) limits the whole run; `WORK_STEP_MINUTES` (default 15)
  limits the install and each check.
- A retried run that already finished, or is waiting, reports its result and does not run
  again. A run still marked `running` starts over from a fresh checkout. Its first push
  replaces its own branch, so a repeat is safe.
- The checkout, the containers and the session's volumes are deleted at the end.

```mermaid
sequenceDiagram
  autonumber
  participant MW as MessageWorkflow or ReviewRunner
  participant TW as TicketWorkWorkflow
  participant A as doTicketWork activity
  participant SB as LocalSandbox (temp checkout)
  participant DK as Docker
  participant CX as Codex

  MW->>TW: start ticket-work-{sessionId}
  TW->>A: doTicketWork (heartbeat 20 s)
  A->>A: AI allowance (pause switch, monthly token limit)
  A->>SB: checkout, branch
  A->>DK: install (network), checks (no network)
  loop up to WORK_MAX_ROUNDS
    A->>CX: run(prompt)
    A->>DK: checks
  end
  A->>A: review rules, commit, push, pull request, evidence, ticket
  A-->>TW: outcome (done, failed, needs_input)
  TW->>TW: sendReplies (the update for the conversation)
```

---

## 5. Several tasks for one employee

### 5.1 What is separate per task [Built]

| Per task           | How                                                                                           |
| ------------------ | --------------------------------------------------------------------------------------------- |
| Control flow       | Its own TicketWorkWorkflow per run                                                            |
| Branch             | One branch per ticket, named after the ticket and the employee                                |
| Checkout           | A fresh temporary folder per run, deleted after                                               |
| Containers         | Fresh containers per step; a volume for dependencies per run; package caches per organization |
| Agent conversation | A new Codex thread per run, never shared                                                      |
| Pull request       | One open pull request per ticket. A repeat request builds on it instead of opening another    |

### 5.2 Capacity [Built differently]

There is no admission control. The limits are:

- `WORK_PER_DAY` (default 5): pieces of ticket work one employee may start in a day. Carrying
  on after an answer does not count.
- One update at a time per pull request. A new request for a ticket whose pull request is
  being updated is queued and starts on the same branch once that update is pushed
  (`afterCurrent`).
- `REVIEW_MAX_REVISIONS` (default 5) per pull request. Then it says so on the pull request and
  stops.
- `CODE_SESSIONS_PER_DAY` (default 30) for code questions.
- The organization's pause switch and monthly token limit (`aiAllowance`).
- On the server, each run's containers get `WORK_CPUS` (2) and `WORK_MEMORY_MB` (4096). The
  deploy guide sizes the server for about two runs at a time.

- **One thing at a time.** An AI employee runs one piece of ticket work at a time, like a
  person. The TicketWorkWorkflow takes the employee's slot first (`claimWorkSlot`, under a
  lock on the employee) and otherwise waits a minute and asks again. Queued work runs oldest
  first; work queued more than a day ago, or running with no progress for 90 minutes, no
  longer holds its place. There is no concurrency setting (`max_concurrency` was dropped in
  0038).
- **Asked while busy.** The request is queued, not refused. The reply names what the
  employee is working on now and says it will pick the new request up when that's done
  (`queueTicketWork` returns `behind`). Code questions are still answered right away.
- A run that has waited a whole day for its slot (`SLOT_MAX_WAITS`) continues as new and
  keeps waiting: it never starts beside other work.
- `ai_profiles.max_open_tasks` (6): tickets in progress per employee. A new ticket past it
  is refused, and the reason is given to the person who asked.

A priority order is planned, not built yet.

### 5.3 Interactions between an employee's tasks

| Situation                                               | Handling today                                                                                 |
| ------------------------------------------------------- | ---------------------------------------------------------------------------------------------- |
| One message names two tickets                           | The ticket action plan may act on up to 3 named tickets; each `work` action queues its own run |
| Two tasks in the same repository                        | Separate branches. Conflicts are left to the pull request review                               |
| Asked again about a ticket with an open pull request    | The new run builds on that pull request's branch                                               |
| Asked again after the pull request was merged or closed | A follow-up on a branch of its own                                                             |
| Employee suspended                                      | Admin action (`POST /v1/employees/:id/suspend`). Running work is not interrupted               |
| Organization paused or token limit reached              | New work is refused before it starts. A run already going finishes                             |

Task dependencies and rebasing onto the target branch are planned, not built yet.

---

## 6. Failures, retries and time limits

### 6.1 Failure cases [Built]

| Failure                                                 | What happens                                                                                                                     |
| ------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------- |
| A model or database error in message handling           | `processInboundMessage` retries up to 6 times with backoff. After that the message stays failed and the sweep may start it again |
| Sending a reply fails                                   | `sendReplies` retries up to 8 times                                                                                              |
| Docker is not running on the worker                     | Work is refused when it is queued, with a reason the employee passes on                                                          |
| The repository's setup check has not passed             | Refused, with what the setup still needs                                                                                         |
| The account cannot push                                 | Checked before any work; `failed` with a hint                                                                                    |
| Install or checks fail before the change                | Install failure fails the run. Failing checks are reported, not required                                                         |
| Checks fail after the last round                        | `failed`, with what was tried                                                                                                    |
| Out of time                                             | `failed`                                                                                                                         |
| The worker dies mid-run                                 | The heartbeat stops; Temporal retries the activity once on a worker; the run starts over                                         |
| The pull request was merged or closed during a revision | Nothing is pushed; the pull request is told                                                                                      |
| Dev evidence fails                                      | The reason goes on the ticket; the work still counts                                                                             |
| Reading a pull request fails                            | Recorded on `pull_requests.error`; the next poll tries again                                                                     |
| Duplicate start                                         | Workflow ids (`message-{id}`, `ticket-work-{sessionId}`) make it a no-op                                                         |

### 6.2 Time limits [Built]

| Setting or timer                 | Value                                                  |
| -------------------------------- | ------------------------------------------------------ |
| `WORK_SESSION_MINUTES`           | 40 minutes per run                                     |
| `WORK_STEP_MINUTES`              | 15 minutes for install and each check                  |
| `doTicketWork` activity          | 75 minutes start to close, heartbeat timeout 2 minutes |
| `CODE_SESSION_SECONDS`           | 240 seconds per code question                          |
| `processInboundMessage` activity | 10 minutes                                             |
| `REVIEW_POLL_SECONDS`            | 60 seconds between pull request checks                 |
| `REVIEW_QUIET_MINUTES`           | 2 minutes without new comments before a revision       |
| `MESSAGE_SWEEP_SECONDS`          | 120 seconds between sweeps                             |
| Colleague question reminder      | After 2 hours, one reminder to the colleague           |
| Colleague question wait          | 4 hours, then the person waiting is told               |
| Waiting for the employee's slot  | Asks again every minute; continues as new after a day  |

A waiting run has no timer. It waits until someone answers in the same conversation, on the
ticket, or in a review comment.

### 6.3 Retry budgets [Built]

| Budget                      | Limit                                |
| --------------------------- | ------------------------------------ |
| Check-fix rounds            | `WORK_MAX_ROUNDS`, default 3         |
| Activity attempts           | `doTicketWork` 2, `checkRepoSetup` 2 |
| Revisions per pull request  | `REVIEW_MAX_REVISIONS`, default 5    |
| Runs per employee per day   | `WORK_PER_DAY`, default 5            |
| Tickets in progress         | `ai_profiles.max_open_tasks`, 6      |
| QA test-fix rounds          | `WORK_MAX_ROUNDS` + 1, at least 2    |
| Retries of one QA test      | 2 (passes on a retry: flaky)         |
| Failed QA rounds per branch | `MAX_QA_ROUNDS`, 3                   |

### 6.4 Interruptions

Planned, not built yet. There is no cancel, pause, reassign or retry command for a running
piece of work.

### 6.5 Cancel, reassign, retry

Planned, not built yet. To try again, people ask the employee again.

---

## 7. Pull request review loop [Built]

### 7.1 Inputs

There are no webhooks. The review watcher (`apps/worker/src/review-runner.ts`,
`engine/src/code/reviews.ts`) polls each open pull request in `conversations.pull_requests`,
least recently checked first, every `REVIEW_POLL_SECONDS`. It reads the pull request's
state and its comments since the last check. It is on when ticket work is on and
`REVIEW_MAX_REVISIONS` is above 0.

### 7.2 Which feedback counts

- Comments signed by an AI employee (`_Name (AI employee)_`) are skipped.
- Approvals and thanks alone ("lgtm", "looks good", "ship it", "thanks") are read and need
  nothing.
- Every other comment, or a "changes requested" review, is something to address.

There is no filter by repository write access or code owners. CI status is not read.

### 7.3 Batching

Once reviewers have been quiet for `REVIEW_QUIET_MINUTES`, all new comments go into one
revision run. Comments are not classified one by one.

### 7.4 The revision

- The run checks out the pull request's branch and builds on the earlier change.
- The same checks, rounds and review rules apply.
- It pushes without force, so commits someone else pushed are never overwritten.
- It replies on the pull request. Comments that needed no change get answers only.
- If the pull request was merged or closed meanwhile, nothing is pushed.
- A question waits like any other run. An answer in a review comment carries it on.
- Requests for more changes in a conversation ("Nova, also fix the spacing") also become
  revisions of the open pull request. If an update to it is already running, the request
  waits for it to push and then builds on it; it is never refused.
- Comments from bots (deploy previews, CI, coverage) are read but never start a revision.

### 7.5 Completion

When the watcher sees the pull request merged or closed, it records `state` and
`closed_at`, writes an audit entry (`code.pr_merged` or `code.pr_closed`) and stops
watching it. Configurable completion criteria are planned, not built yet.

---

## 8. QA engineer

### 8.1 What it does

The QA engineer (`qa_engineer`, kit `work: 'qa'`) is hired like any engineer. Asked "can
you test PF-12?" (Chat, email or a Jira comment), it tests the ticket end to end and posts
a QA report. It never changes the app's code and never takes the ticket. After a failed run
it may assign the ticket back to the developer and move it (§8.3). `runTicketWork` hands
its sessions to `runQaWork` (`code/qa.ts`). The same limits apply as for other ticket work:
one run at a time, `WORK_PER_DAY`, `max_open_tasks`, a repository whose setup check passed.

### 8.2 A QA run

1. **What to test**: the ticket's open pull request (one an employee opened, else one on
   GitHub or Bitbucket whose title or branch names the key), else the base branch.
2. Check out that branch, install, start test databases, run the project's checks.
3. Serve the app with its preview command, without network. A Playwright container on the
   app's network waits for it and signs the test user in once, when the repository has one.
4. The coding agent writes Playwright tests from the ticket, in `.aiw-qa/` only. Anything
   it changes outside that folder is put back, so the app is tested as the developer left it.
5. The tests run with two retries. A test that passes on a retry is "flaky", not failed.
6. Failures go back to the agent: it fixes its own wrong tests, or keeps a real bug with a
   severity. Up to `WORK_MAX_ROUNDS` + 1 rounds (at least 2); it stops early when the tests
   did not change.
7. The report: verdict (`passed`, `failed` or `blocked`), what was tested, each test with its
   steps, each bug with steps, expected, actual and test output. Stored in
   `code_sessions.qa_report`, posted on the ticket, the people on it @mentioned, and the
   conversation told. The dashboard's Work tab shows it.
8. **Blocked** (the app would not start, install failed, no preview command): the report
   says so and that nothing goes back to the developer.
9. **Failed**: it goes back to the developer (§8.3).

Not built yet: picking tickets up from a QA status, committing the tests, and testing a
staging URL.

### 8.3 Sending failed work back

`code/qa-send-back.ts`. After a failed run:

1. **The developer**: the AI employee whose open pull request was tested, else the ticket's
   assignee. When the employee may change tickets, the ticket is assigned back to them and
   moved to a working status (Reopened, In Progress, In Development or To Do; never Done, QA
   or Review). The developer is @mentioned first in the result comment.
2. **An AI developer fixes it.** A fix run is queued on its pull request (`code_sessions.qa_for`
   = the QA run), with each problem's steps, expected and actual result, and test output as
   the work. One fix run at a time per pull request. It runs like a review revision: same
   branch, checks, a reply on the pull request. The QA run's TicketWorkWorkflow starts it as
   a child workflow (`followUps`).
3. **Retest.** When the fix is pushed, a new QA run is queued for the same QA engineer
   (`continues` = the failed run) and started the same way. It checks the problems it found
   first, then the rest of the ticket. A person developer asks QA again when it's fixed.
4. **At most 3 rounds** (`MAX_QA_ROUNDS`) of failed QA on the same branch. On the third, it
   stops sending the ticket back, @mentions the product managers (by title in the org chart)
   and the reporter, and says it needs a decision.

Each step is logged and audited (`qa.sent_back`, `qa.escalated`). A tracker that refuses an
assignment or move is logged and does not fail the run.

### 8.4 Evidence in Google Drive

Every run keeps its evidence in the employee's own Google Drive, in
`Ontenure evidence/<ticket>/<date time> <kind>/`: screenshots, the comment text, the backend
report, and for QA the failure screenshots, Playwright's results, the report and the tests.
The folder is shared read-only with the company's domain (not listed in search) and its link
goes on the ticket above the signature and in `code_sessions.evidence_url`.

- The scope is `drive.file`: the app sees only files it made, never the rest of the Drive.
  It is asked for when Google Chat and Gmail are set up (the same Pub/Sub setting).
- Shared folder: the ticket gets the text and the link, no attachments.
- No Drive access, Google failing, or sharing turned off in the Workspace: the pictures are
  attached on the ticket as before. Drive never stops the work.
- Employees linked before Drive was asked for show a warning on their Google account card;
  **Reconnect** signs in to the same account again and adds the permission without changing
  the employee's state (`saveReconnectedIdentity`).

---

## 9. Completion and learning

When a run opens or updates a pull request, it is `done`. There is no completion summary,
no learning step and no `task_outcomes` table. Memory comes from conversations instead
(FactsWorkflow, `engine/src/facts-extract.ts`). The Tasks page scorecard is the outcome
record.

---

## 10. Data written along the lifecycle

| Phase                 | Tables                                                                   |
| --------------------- | ------------------------------------------------------------------------ |
| Message intake        | `conversations.inbound_messages`, `conversations.message_decisions`      |
| Replies and updates   | `conversations.outbound_messages`                                        |
| Ticket actions        | `conversations.ticket_actions`                                           |
| Work without a ticket | `conversations.ticket_requests`                                          |
| Runs                  | `conversations.code_sessions`                                            |
| QA reports            | `code_sessions.qa_report`; fix runs `code_sessions.qa_for`               |
| Evidence folders      | `code_sessions.evidence_url` (the files are in the employee's Drive)     |
| Pull requests         | `conversations.pull_requests`                                            |
| Repository setup      | `workforce.repo_setups`, `workforce.employee_repos`                      |
| Every change          | `platform.audit_logs`, `platform.outbox_events` (through `recordChange`) |
| Product analytics     | `platform.product_events`                                                |

## 11. Decisions

- Human approval of plans or actions: dropped. AI employees act on their own with automatic
  guardrails; people review the pull request.
- Codex is the coding agent, on the worker host, with the project's code run in Docker
  containers. A VM sandbox with the Claude Agent SDK was not built. Claude Code can be a
  second adapter behind the same `CodeAgent` interface.
- Polling instead of webhooks for pull requests and Jira, so no public URL is needed.
- Evidence lives in the employee's own Drive, not in storage we run: the customer keeps
  their data, under their own Workspace rules.
- One piece of work at a time per employee, like a person. Running several at once made it
  hard to follow what an employee was doing and raced on shared branches. Work asked for
  meanwhile is queued and the asker told, never refused.
- QA hand-back is automatic, without a person in between, and capped at 3 rounds: after that
  a product manager decides, so an AI developer and an AI QA engineer can't loop forever.
- Still planned: cancel and retry commands, a priority order, task dependencies.
