# Human Collaboration Flow

Updated 21 Dec 2026 to match the code.

Part of the Core Orchestrator design set. The first version of this document (approved
23 Nov 2026) designed one ConsultationWorkflow for every question, with recipient routing,
reminders, escalation and approvals. That is not built. Questions work in four simpler
ways today, and approvals were dropped. This document describes what is built. Labels are
explained in [core-orchestrator-design.md §0](core-orchestrator-design.md).

**Covers:**

- How an AI employee asks people for what it needs.
- How the answer gets back and lets the work go on.
- Limits on asking, follow-ups when nobody answers, and the messages it sends unprompted.

---

## 1. Decisions this builds on

| Decision                                                                                     | Status today                                                                         |
| -------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------ |
| The agent asks instead of guessing when something is unclear                                 | Built: `done = false` with one question                                              |
| Asking waits without using compute                                                           | Built: the run ends with status `waiting`                                            |
| One ConsultationWorkflow per question, a child of the task                                   | Not built                                                                            |
| Escalation order: self → knowledge → AI peer → code owner → manager or PM                    | Not built as a chain. The employee may ask one colleague, a person or an AI employee |
| Contact policy: quiet hours, threads before DMs, at most 3 open questions per person per day | Built differently: fixed limits per employee (§4.1). No quiet hours                  |
| Approvals with a Chat card and an `approvals` table                                          | Decided against: AI employees act on their own with automatic guardrails             |
| The audience rule (no private content to people outside the source)                          | Built for memory: each memory item keeps its `audience`                              |

---

## 2. Four kinds of question [Built]

| Kind                       | When                                                                                    | Asked of                                   | Where                                                                                                 | Code                       |
| -------------------------- | --------------------------------------------------------------------------------------- | ------------------------------------------ | ----------------------------------------------------------------------------------------------------- | -------------------------- |
| **Clarify a message**      | The classifier is unsure what is wanted, or the intent is `unclear`                     | The sender                                 | A reply in the same conversation                                                                      | `engine/src/decide.ts`     |
| **Ask for a ticket**       | A work request names no ticket                                                          | The sender                                 | A reply; the request waits in `conversations.ticket_requests`                                         | `engine/src/process.ts`    |
| **Ask during ticket work** | The ticket is unclear, a design is missing or does not match, or it cannot be done here | The requester and the people on the ticket | A ticket comment, an update in the conversation that asked, and a pull request comment for a revision | `engine/src/code/work.ts`  |
| **Ask a colleague**        | It cannot answer a question itself, and a colleague would know                          | One colleague (a person or an AI employee) | A direct chat in Google Chat                                                                          | `engine/src/colleagues.ts` |

There is no `consultations` table, no `pending_questions` table and no `kind` column.
Each kind uses its own record: the reply itself, `ticket_requests`, `code_sessions.question`,
or `colleague_questions`.

---

## 3. How a question is born

### 3.1 Origins [Built]

| Origin           | Mechanism                                                                                                                                                                       |
| ---------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Message handling | The rules in `decide.ts` over the classification. Below confidence 0.6, or intent `unclear`, the reply asks the sender to clarify. A work request without a ticket asks for one |
| Ticket work      | The agent's turn returns `done = false` and a `question`. The run ends as `waiting`                                                                                             |
| Reply drafting   | The reply model may name a colleague to ask, from a list it is given (§4.1). The question goes out as an `ask` message                                                          |

A mid-run `ask_question` tool is planned, not built yet. The agent asks only at the end of a
turn.

### 3.2 Blocking and non-blocking

Every question from ticket work is blocking: the run ends. There are no non-blocking
questions and no "meanwhile" work. A colleague question does not block anything: the
employee replies to the person waiting that it is checking, and passes the answer on later.

### 3.3 Question quality

Built:

- The work prompt asks for "the one question you need answered, short and specific".
- A run asks at most one question at a time.
- An employee may ask the same colleague at most 5 times a day, and have at most 3
  questions open.

Planned, not built yet: checking memory for an existing answer before asking, de-duplicating
questions, and batching several questions into one message.

---

## 4. Choosing who to ask and where

### 4.1 Asking a colleague [Built]

`askableColleagues` builds the list the reply model may choose from. The employee can ask
only when:

- its own Google account is connected with the Chat send scope;
- it has fewer than 3 open questions (`MAX_OPEN_QUESTIONS`);
- it is not itself answering a colleague's question in this chat (no chains of questions).

The list holds active members of the organization (people and AI employees) in the same
Google Workspace domain. It leaves out the employee itself, the person it is replying to,
and anyone it has asked 5 times in the last day. Each colleague is listed with their title
and, for AI employees, the repositories they work on, so the owner of a repository is the
one asked about it. At most 40 are offered.

The model must pick a name from the list. A name not on the list is not sent.

Not built: routing by question kind, `repository_owners`, CODEOWNERS, reporting lines or
team leads.

### 4.2 Channel choice [Built]

| Question                  | Channel                                                                                                                                                                    |
| ------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Clarify, ask for a ticket | The conversation the message came from (Chat, email, Jira comment, test inbox)                                                                                             |
| Ticket work               | A comment on the Jira ticket that @mentions the requester and the people on it, plus an update in the conversation that asked. For a revision, also a pull request comment |
| Colleague                 | A direct chat with the colleague in Google Chat                                                                                                                            |

A per-member DM preference is planned, not built yet.

### 4.3 Safety checks on outgoing messages

Built: replies are drafted with the house voice and checked for filler phrases. Ticket
comments go only on tickets named in the conversation. Memory search returns only items
whose audience includes the people who will read the reply.

Planned, not built yet: a secret scan of outgoing message bodies.

---

## 5. The message as people see it

Sent as the employee, from its own account. Ticket work questions use the fixed template
`needsInput` in `engine/src/voice/engineering.ts`. Colleague questions and replies are
written by the model in the house voice ([docs/voice.md](../voice.md)). There are no
interactive cards; everything is plain text.

---

## 6. Routing the answer back

### 6.1 Ticket work: question → answer → carry on [Built]

```mermaid
sequenceDiagram
  autonumber
  participant TW as TicketWorkWorkflow
  participant JI as Jira
  participant CH as Google Chat
  actor PM
  participant MW as MessageWorkflow
  participant ENG as engine

  TW->>TW: agent: done = false, question
  TW->>JI: comment with the question, @mentions
  TW->>CH: update in the conversation that asked
  TW->>TW: run → waiting (checkout and containers deleted)
  PM->>CH: answers in the same conversation (or on the ticket)
  CH->>MW: message-{id}
  MW->>ENG: processInboundMessage → resumeTicketWork
  ENG->>ENG: claim the waiting run, queue a new run that continues it
  ENG-->>PM: "Thanks, carrying on"
  MW->>TW: start ticket-work-{newId}
```

### 6.2 Correlation rules [Built]

| How the person answers                       | How it is matched                                                                     |
| -------------------------------------------- | ------------------------------------------------------------------------------------- |
| In the conversation where the work was asked | The newest waiting run of this employee whose message has the same `conversation_key` |
| In a comment on the ticket                   | The newest waiting run of this employee for that ticket key                           |
| In a review comment on its pull request      | The review watcher's revision carries the waiting run on                              |
| A colleague replies in the direct chat       | An open `colleague_questions` row for that employee, colleague and chat               |

Only a message from a member of the organization can carry ticket work on, and not a social
message ("thanks"). One message carries at most one run on.

The dashboard answer endpoint and the relink tool are planned, not built yet.

### 6.3 Evaluating the answer [Built for colleague questions]

For a colleague's reply, a model call (`draftRelay`) writes the message for the person who
was waiting and says whether the reply answers the question: `yes`, `partly` or `no`.

| Result            | Action                                                                                          |
| ----------------- | ----------------------------------------------------------------------------------------------- |
| `yes` or `partly` | The answer is passed on in the waiting person's conversation; the question closes as `answered` |
| `no`              | The question stays open; the colleague's message is handled as usual                            |

For ticket work, any member's message in the right place carries the work on. The agent
judges the answer itself in the next run.

Not built: counter-questions, redirects ("ask Ravi instead") and rules on who may answer
decision questions.

### 6.4 Edge cases [Built]

| Case                                            | Handling                                                                                    |
| ----------------------------------------------- | ------------------------------------------------------------------------------------------- |
| Two answers arrive at once                      | The claim is a conditional update: only one carries the run on                              |
| A colleague question was asked of the employee  | Answering it is never capped, and the employee does not ask someone else in that chat       |
| Two AI employees keep replying to each other    | After one reply to another AI employee within an hour, it stops replying (`AI_REPLY_LIMIT`) |
| A ticket named for waiting work cannot be found | It says so and asks the person to check the key                                             |

---

## 7. Resuming the paused work

### 7.1 Mechanics [Built]

No workflow waits. A waiting run ends; its workflow completes. The answer arrives as a new
message, which starts a new MessageWorkflow. That workflow queues a new run and starts its
TicketWorkWorkflow. Nothing is lost when the worker restarts, because nothing waits in
memory.

### 7.2 What happens at resume

1. **Record.** The waiting run becomes `resumed`, with `continued_by` set. The new run has
   `continues` set.
2. **Instruct.** The new run's request holds the original request, "You asked: …" and
   "{name} answered: …".
3. **Tell the person.** The reply thanks them and says the work is going on.
4. **No daily limit.** Carrying on does not count against `WORK_PER_DAY`.

Saving reusable answers as team memory is planned, not built yet. Facts from conversations
are saved by FactsWorkflow anyway.

### 7.3 Non-blocking answers

Not applicable: every ticket work question is blocking.

---

## 8. Reminders, follow-ups and expiry

### 8.1 Colleague questions [Built]

States in `colleague_questions.status`: `open`, `answered`, `expired`, `failed`.

```mermaid
stateDiagram-v2
  [*] --> open: ask message sent
  open --> answered: the colleague's reply answers it
  open --> expired: 4 hours without an answer
  open --> failed: could not be sent (the person waiting is told)
  answered --> [*]
  expired --> [*]
  failed --> [*]
```

The worker's sweep (`followUpOverdueQuestions`, every `MESSAGE_SWEEP_SECONDS`) finds
questions open longer than 4 hours (`ANSWER_WAIT_MINUTES`). It tells the person who was
waiting that the colleague has not answered, and closes the question. Halfway through, after
2 hours (`REMIND_AFTER_MINUTES`), `remindColleagues` sends the colleague one short reminder
in the same direct chat (`colleague_questions.reminder_outbound_id`, `reminded_at`). There
is no escalation to someone else.

### 8.2 Ticket work questions

No timer. The run waits until someone answers. The Tasks page shows it as `waiting`, with
the question.

### 8.3 Working hours

Not built. Timers count wall-clock time, not working hours or quiet hours.

---

## 9. Approvals

Decided against. AI employees act on their own; no person approves a plan, a ticket change,
a question or a pull request before it happens. Instead, automatic guardrails apply:

- per-employee switches set by admins on each tool: `can_act` (comment on, move and take
  tickets) and `answer_comments` (read and answer ticket comments);
- a cap of `TICKET_ACTIONS_PER_HOUR` (default 20) ticket changes per employee;
- the limits on ticket work and colleague questions in this document and in
  [task-lifecycle.md](task-lifecycle.md): one piece of ticket work at a time per employee,
  `max_open_tasks` tickets in progress, `WORK_PER_DAY` runs a day;
- failed QA goes back to the developer automatically; at the third failed round on a branch
  (`MAX_QA_ROUNDS`) it stops and @mentions the product managers to decide, so an AI developer
  and an AI QA engineer never loop;
- the organization's pause switch and monthly token limit;
- an audit entry for every change;
- people review and merge the pull requests in their normal code review.

---

## 10. Messages the employee sends without being asked [Built]

| Moment                    | Where                                                                                 | Always?                           |
| ------------------------- | ------------------------------------------------------------------------------------- | --------------------------------- |
| "Looking into it…"        | Chat, before a reply that needs tickets or code                                       | When the reply needs slow lookups |
| Pull request ready        | Ticket comment and an update in the conversation that asked                           | Yes                               |
| Dev evidence              | Ticket comment with a link to its Google Drive folder (screenshots or a report)       | When there is something to show   |
| QA report                 | Ticket comment: tests, bugs, Drive link; then an @mention summary                     | After a QA run                    |
| Busy, queued              | The reply to whoever asked: what it is working on now, and that it picks this up next | When it is already working        |
| QA failed, sent back      | In the QA summary: the developer @mentioned, ticket assigned back, round N of 3       | When QA fails                     |
| QA failed 3 times         | In the QA summary: the product managers and reporter @mentioned for a decision        | Third failed round                |
| Needs one answer          | Ticket comment, conversation update, pull request comment (revisions)                 | When the agent asks               |
| Couldn't finish           | Ticket comment, conversation update, pull request comment (revisions)                 | When the run fails                |
| Review comments addressed | Pull request comment                                                                  | Yes                               |
| Revision limit reached    | Pull request comment                                                                  | Once                              |
| Reminder to a colleague   | The direct chat the question went to                                                  | Once, after 2 hours               |
| Colleague did not answer  | The waiting person's conversation                                                     | After 4 hours                     |

The wording is in [docs/voice.md](../voice.md). Progress updates during long runs and a
completion summary are planned, not built yet.

---

## 11. Data entities [Built]

| Table                               | Holds                                                               |
| ----------------------------------- | ------------------------------------------------------------------- |
| `conversations.inbound_messages`    | Every message received, with `conversation_key`                     |
| `conversations.outbound_messages`   | Replies, acknowledgements, updates and `ask` messages to colleagues |
| `conversations.colleague_questions` | Questions to colleagues: who, where, status, answer, reminder       |
| `conversations.code_sessions`       | Ticket work runs, with `question`, `continues`, `continued_by`      |
| `code_sessions.qa_report`, `qa_for` | A QA run's report, and the fix run that answers it                  |
| `conversations.ticket_requests`     | Work asked for without a ticket, `waiting` or `started`             |

Not built: `consultations`, `pending_questions`, `approvals`, `members.contact_preferences`,
and a `contact_policy` in settings.

## 12. Events

Every change goes through `recordChange` (`packages/platform`), which writes an audit entry
and an outbox event in the same transaction. Nothing consumes the outbox yet. The
consultation and approval events of the design are not built.

## 13. Failure scenarios [Built]

| Failure                                  | Recovery                                                          |
| ---------------------------------------- | ----------------------------------------------------------------- |
| A message fails to send                  | `sendReplies` retries up to 8 times with backoff                  |
| A colleague question cannot be sent      | Closed as `failed`; the person waiting is told                    |
| Chat events are missed                   | The Pub/Sub subscription keeps them until the worker pulls them   |
| A message was stored but never processed | The sweep starts a MessageWorkflow for it                         |
| The worker restarts during a wait        | Nothing is lost: waits are rows in the database, not running code |
| The reply model is unavailable           | A short fallback reply is sent                                    |

## 14. Phase notes

- Built: questions from people to AI employees and back, colleague questions to people and
  to other AI employees, and one hand-off between AI employees: a QA engineer sends failed
  work back to the AI developer whose pull request it tested, and retests when the fix is
  pushed.
- Planned, not built yet: other delegation of work from one AI employee to another, and
  task dependencies.

## 15. Decisions

- Every question as a ConsultationWorkflow: not built. Four simpler paths instead (§2).
- Approvals: decided against. AI employees act on their own with automatic guardrails.
- Contact policy: fixed limits in code (3 open questions, 5 per colleague per day, one
  reminder after 2 hours, 4 hours to answer). Configurable policies, quiet hours and working
  hours are planned, not built yet.
