# Session Management

Updated 21 Dec 2026 to match the code.

Part of the Core Orchestrator design set. The first version of this document (approved
23 Nov 2026) designed Claude Agent SDK sessions that live across sandboxes, with
checkpoints in object storage. That is not built. Ticket work uses the Codex coding agent
instead, and each run starts a new agent conversation. This document describes what is
built. Labels are explained in [core-orchestrator-design.md §0](core-orchestrator-design.md).

**Covers:**

- What an agent session is today, and when a new one starts.
- How work carries on after a question, a review or a new request.
- What happens to work when a run fails.
- Instructions that arrive while a run is going.

---

## 1. Concepts

| Term             | Meaning today                                                                                                                                                                                                                                               | Where                                               |
| ---------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------- |
| **Run**          | One piece of ticket work or one code question: a row in `conversations.code_sessions` (`kind = 'change'` or `'question'`)                                                                                                                                   | `engine/src/code/work.ts`, `questions.ts`           |
| **Agent thread** | One Codex conversation (`@openai/codex-sdk`), started by `CodexAgent.startWork` or `CodexAgent.ask`. It lives only for one run                                                                                                                              | `engine/src/code/agent.ts`                          |
| **Round**        | One turn of the thread in ticket work: the agent changes code, the checks run. Failures go back as the next turn of the same thread, up to `WORK_MAX_ROUNDS`                                                                                                | `code_sessions.rounds`                              |
| **Carrying on**  | A new run that continues earlier work: after an answer (`continues` → the waiting run), a revision of an open pull request (`pull_request_id`), a developer's fix after failed QA (`qa_for` → the QA run), or a QA retest (`continues` → the failed QA run) | `code_sessions.continues`, `continued_by`, `qa_for` |
| **Checkout**     | A fresh temporary folder with the repository, plus a private folder for the agent's own state (`HOME`, `CODEX_HOME`). Both are deleted at the end of the run                                                                                                | `engine/src/code/sandbox.ts`                        |

Planned, not built yet: task briefs, generations, checkpoints and assignments. The design's
rule "never share a session across tasks or employees" holds trivially: a thread never
outlives its run.

---

## 2. Session states

There is no `agent_sessions` table and no session state machine. The run's own status
(`queued`, `running`, `waiting`, `resumed`, `done`, `failed`) is the only state. See
[task-lifecycle.md §2.2](task-lifecycle.md).

A run that waits for an answer keeps nothing alive: no checkout, container or thread. This
meets the design's goal of waiting without using compute, in a simpler way.

---

## 3. New or carried on

### 3.1 The rule [Built]

Every run starts a new agent thread. Work carries on through git and the prompt, not
through a stored conversation:

| Situation                                                 | What the new run gets                                                                                                                                             |
| --------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| First work on a ticket                                    | A new branch from the organization's branch. The work prompt: the ticket, the request with the conversation before it, the employee's role rules and instructions |
| An answer to the agent's question                         | The same ticket and repository. The request plus "You asked: …" and "{name} answered: …". It does not count against `WORK_PER_DAY`                                |
| Review comments on its pull request                       | The pull request's branch, with the earlier change. The revision prompt with the comments. Never starts over                                                      |
| A new request in a conversation, pull request open        | Treated like review comments on that pull request's branch                                                                                                        |
| A new request after the pull request was merged or closed | A follow-up on a branch of its own                                                                                                                                |
| A QA engineer is asked to test a ticket                   | The ticket's open pull request's branch (or the base branch). The QA prompt: the ticket, the request, what is tested                                              |
| QA failed and the developer is an AI employee             | A fix run on the developer's pull request branch. The request is the QA report: each problem's steps, expected and actual result, test output                     |
| The fix was pushed                                        | A QA retest on the same branch. The request names the commit, the problems found last time and what the developer says it changed                                 |
| A code question                                           | A read-only thread on a fresh checkout. A retried message reuses its stored answer                                                                                |

Within one run, the thread is reused across rounds, so the agent sees its own earlier
changes and the check failures.

### 3.2 The planned resume policy

The resume conditions (idle at most 7 days, context under 60 % of the window, at most 3
compactions, same model and SDK version, fresh after a hand-back) are not built. They have
nothing to apply to while threads end with their run.

### 3.3 Per kind of run

| Kind                                       | Thread                                                                                                    | Sandbox                                               |
| ------------------------------------------ | --------------------------------------------------------------------------------------------------------- | ----------------------------------------------------- |
| Ticket work (`change`)                     | New per run, reused across rounds                                                                         | Codex `workspace-write`, no network, `.git` read-only |
| Revision (`change` with `pull_request_id`) | New per run                                                                                               | Same                                                  |
| QA run (`change`, QA engineer)             | New per run, reused across test-fix rounds                                                                | Same; anything changed outside `.aiw-qa/` is put back |
| Code question (`question`)                 | New per question                                                                                          | Codex `read-only`, no network                         |
| Chat reply                                 | No agent thread: a structured model call (`engine/src/llm.ts`) with the conversation, memory and evidence | None                                                  |

There is no separate plan run.

### 3.4 What replaces the task brief

Planned, not built yet: a `brief.md` handoff note. Today a new run learns the past from:

- the ticket, read again from Jira;
- the request text stored on the run (`code_sessions.request`, up to 8,000 characters),
  which includes the conversation before it and any question and answer;
- the branch, which holds every change that was pushed.

---

## 4. Checkpoints

Not built. Work in progress is never stored outside the checkout. The agent is told to
change nothing when it has to ask, so a waiting run has nothing to keep. A run that fails
before pushing loses its changes. Its summary of what it tried is stored in
`code_sessions.answer` and posted on the ticket.

Pushed work is the only durable state. The first push of a ticket's branch replaces it
(force push, its own branch only). Revisions push without force.

---

## 5. Instructions to a running run

Mid-run instructions are planned, not built yet. A message that arrives while a run is
going is handled as a normal message:

- An answer to a question of a run that is not waiting yet is not attached to it.
- A new request for a ticket whose pull request is being updated is queued. It starts on
  the same branch once that update is pushed, and builds on it.
- Other requests are queued as their own work. The employee works on one thing at a time,
  so the reply says what it is working on now and that it picks this up next. The limits
  are in [task-lifecycle.md §5.2](task-lifecycle.md).

---

## 6. Data model [Built]

`conversations.code_sessions` holds every run. The columns that matter here:

| Column                                         | Purpose                                                      |
| ---------------------------------------------- | ------------------------------------------------------------ |
| `kind`                                         | `question` or `change`                                       |
| `status`                                       | `queued`, `running`, `waiting`, `resumed`, `done`, `failed`  |
| `agent`, `model`                               | `codex` and the model used                                   |
| `issue_key`, `repo`, `host`                    | The ticket and the repository                                |
| `base_branch`, `work_branch`                   | Where it started and its own branch                          |
| `request`                                      | What was asked, with the conversation, and any answer        |
| `question`                                     | What it asked, while waiting                                 |
| `continues`, `continued_by`                    | The run it carries on from, and the one that carried it on   |
| `pull_request_id`                              | For a revision: the pull request it updates                  |
| `qa_for`                                       | For a fix after failed QA: the QA run whose report it fixes  |
| `qa_report`                                    | For a QA run: verdict, what was tested, test cases, bugs     |
| `evidence_url`                                 | The run's evidence folder in the employee's Google Drive     |
| `rounds`, `checks`                             | Check-fix rounds, and the checks of the last round           |
| `input_tokens`, `output_tokens`, `duration_ms` | Usage, counted toward the monthly token limit                |
| `answer`, `error`                              | The answer (questions), or what was tried and why it stopped |

Only one answer can carry a waiting run on: the claim (`waiting` → `resumed`) is a
conditional update. One run per message and repository is a unique index; it leaves out
revisions and runs that continue another (QA retests share their message with the run
before them).

---

## 7. Failure and interruption cases

| Case                                                   | What happens                                                                                   |
| ------------------------------------------------------ | ---------------------------------------------------------------------------------------------- |
| The worker dies during a run                           | The activity heartbeat stops. Temporal retries once. The run starts over from a fresh checkout |
| The agent does not finish in time                      | `failed`, with what it tried                                                                   |
| Docker stops during a run                              | `failed`: "the machine I run code on (Docker on the worker) stopped running"                   |
| The agent asks a question                              | `waiting`. The checkout and containers are deleted. The answer starts a new run                |
| The pull request is merged or closed during a revision | Nothing is pushed; the pull request is told                                                    |
| The employee is suspended or terminated                | Running work is not interrupted                                                                |
| The employee is busy with other work                   | The run stays `queued` and asks for the slot every minute. It starts when the other run ends   |
| Model or Codex version changes                         | No effect: no thread is kept between runs                                                      |

---

## 8. Restore sequence

Not built: there is nothing to restore. A run that carries on checks out the branch again:

```mermaid
sequenceDiagram
  autonumber
  participant P as Person
  participant MW as MessageWorkflow
  participant W as engine (resumeTicketWork)
  participant TW as TicketWorkWorkflow
  participant CX as Codex

  P->>MW: answer in the same conversation or on the ticket
  MW->>W: is a run waiting here?
  W->>W: claim the waiting run (waiting → resumed), insert a queued run that continues it
  MW->>TW: start ticket-work-{newId}
  TW->>TW: fresh checkout, new branch (or the pull request's branch)
  TW->>CX: new thread: request, "You asked …", "{name} answered …"
```

---

## 9. Security

| Concern                | Control today                                                                                                                       |
| ---------------------- | ----------------------------------------------------------------------------------------------------------------------------------- |
| Repository credentials | The checkout is made by our code; the credential is removed before the agent starts. The agent has no network                       |
| Agent state            | Kept in the run's private folder, outside the repository, and deleted with it                                                       |
| Figma token            | Passed only to the Figma MCP server process, excluded from the agent's shell environment                                            |
| Project keys           | Stored encrypted. Mounted read-only into containers for the steps they are meant for, never given to the agent                      |
| Running project code   | In containers: no secrets from the worker, no network for checks, unprivileged user, limits on CPU, memory and processes            |
| Prompt injection       | The ticket, the request and the repository are marked as data in the prompt. Review rules and the migration guard run on the result |
| Evidence               | Kept in the employee's own Drive with the `drive.file` scope (only files the app made). Folders shared read-only with the company   |

---

## 10. Phase 0 validation

The spikes for Claude Agent SDK resume (S4) were not run. They are not needed while
threads end with their run.

## 11. Decisions

- Claude Agent SDK sessions in VM sandboxes: not built. Codex runs on the worker host in its
  own sandbox, and the project's code runs in Docker containers. Claude Code can be a second
  adapter behind `CodeAgent`.
- Carry work on through git and the prompt, not through stored sessions.
- Planned, not built yet: mid-run instructions, a task brief, checkpoints.
