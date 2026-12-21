# Ontenure

Companies hire AI employees that work like colleagues. Each one has its own Google Workspace
account. It answers in Google Chat, Gmail and Jira comments, comments on and moves Jira
tickets, writes the code for a ticket and opens a pull request on GitHub or Bitbucket, and
addresses review comments. It acts on its own, within automatic guardrails.

Roles that can be hired today (`packages/workforce/src/role-templates.ts`):

- **Frontend engineer**: web UIs, with screenshots of the change as dev evidence.
- **Backend engineer**: Node.js APIs and services, with a report of tests and API changes.
- **QA engineer**: asked to test a ticket, it tests the ticket's pull request end to end with
  Playwright and posts a QA report. Failed work goes back to the developer; an AI developer
  fixes it and QA retests, for at most 3 rounds before the product managers decide.

The full-stack engineer is shown as coming soon. Each employee works on one piece of ticket
work at a time; work asked for meanwhile is queued and the asker told. Evidence of each run
(screenshots, reports, QA results) is kept in the employee's own Google Drive and linked on
the ticket.

The code packages still use the working name `@aiw/*` (AI Workforce).

Design documents live in [`docs/`](docs/). Start with
[`docs/architecture/core-orchestrator-design.md`](docs/architecture/core-orchestrator-design.md),
which describes what is built and what is still planned. How the employees write is in
[`docs/voice.md`](docs/voice.md). Analytics is in [`docs/analytics.md`](docs/analytics.md).

## Layout

| Path                 | What it is                                                                                                                                               |
| -------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `apps/web`           | **web** process: REST API on port 4000 (Fastify). Sign-in, dashboard API, Google OAuth callback                                                          |
| `apps/worker`        | **worker** process: Temporal workflows and activities, plus the intake loops (Google Chat and Gmail, Jira comments, pull request reviews)                |
| `apps/egress`        | **egress** process: a placeholder that only reports health on port 4100. The credential proxy it was meant to be is not built                            |
| `apps/dashboard`     | Public website and organization dashboard (Next.js) on port 3000. With `NEXT_PUBLIC_LANDING_ONLY=true`, the website and waitlist only                    |
| `packages/config`    | Validated environment config (Zod)                                                                                                                       |
| `packages/logger`    | Structured logging (pino) with correlation ids and OpenTelemetry                                                                                         |
| `packages/db`        | Postgres access (Kysely), migrations, row-level security per organization, and the `pnpm beta` operations CLI                                            |
| `packages/platform`  | Audit log, outbox events, encrypted secrets, product events                                                                                              |
| `packages/workforce` | Organizations, people, teams, AI employees, role templates, lifecycle, linked accounts, tools and repositories                                           |
| `packages/engine`    | What AI employees do: message handling, models, memory, channels, tickets, code work, QA, Drive evidence, designs, voice, colleague questions, AI limits |
| `deploy/`            | Production setup on one server with Docker Compose, and the website alone on Vercel. Runbook: [deploy/README.md](deploy/README.md)                       |

## Run it locally

Requires Node 22+ and pnpm 10. For Postgres and Temporal, either Docker, or Homebrew:
`brew install postgresql@18 pgvector temporal`.

```bash
pnpm install
pnpm dev
```

`pnpm dev` (`scripts/dev.mjs`) does this:

1. Creates `.env` from `.env.example` if it is missing. It generates `SESSION_SECRET` and
   `TOKEN_ENCRYPTION_KEY` if they are not set.
2. Starts Postgres (with pgvector) and Temporal. It uses Docker Compose when Docker is
   running. Otherwise, or when `.data/postgres` already exists, it runs local binaries
   under `.data/`. Set `DEV_SERVICES=docker` or `DEV_SERVICES=local` to choose.
3. Runs the database migrations.
4. Starts web, worker, egress and dashboard. Ctrl+C stops them and the services it started.

Then open:

- Dashboard: http://localhost:3000
- API: http://localhost:4000 (`/healthz`, `/readyz`, `/v1/meta`)
- Temporal UI: http://localhost:8233

Locally you sign in by email (`AUTH_DEV_LOGIN=true`). Models need `OPENAI_API_KEY`;
memory embeddings need `VOYAGE_API_KEY`. Ticket work needs Docker running on your machine
(`WORK_SANDBOX=docker`). Google Chat, Gmail and evidence in Google Drive need the Google
settings in `.env.example`.
Without them, the worker logs what is off and the rest still runs.

Check the worker end to end with `pnpm --filter @aiw/worker ping`.

## Everyday commands

| Command           | Does                                                     |
| ----------------- | -------------------------------------------------------- |
| `pnpm check`      | lint, formatting, type-check and tests (same as CI)      |
| `pnpm test`       | all tests (DB tests run when `TEST_DATABASE_URL` is set) |
| `pnpm db:migrate` | apply migrations (`:down` reverts one, `:status` lists)  |
| `pnpm build`      | build every app                                          |
| `pnpm beta …`     | private beta operations (below)                          |

A pre-commit hook formats and lints staged files, and scans for secrets when
[gitleaks](https://github.com/gitleaks/gitleaks) is installed. CI runs all checks, a
migration up/down/up cycle, a full-history secret scan and the backend image build.

## Private beta operations

`pnpm beta` works on the database in `DATABASE_URL` (`packages/db/src/beta.ts`). On the
server, run it through the `tools` service (see [deploy/README.md](deploy/README.md)).

| Command                                          | Does                                                      |
| ------------------------------------------------ | --------------------------------------------------------- |
| `pnpm beta list [requested\|approved\|declined]` | Waitlist requests (default: requested)                    |
| `pnpm beta approve <email>` or `@<domain>`       | Let a person or a company domain register an organization |
| `pnpm beta decline <email>`                      | Mark a request declined                                   |
| `pnpm beta revoke <email\|@domain>`              | Take access back (existing organizations keep working)    |
| `pnpm beta orgs`                                 | Organizations, this month's tokens, limits                |
| `pnpm beta pause <org domain\|all> [reason]`     | Off switch: no new AI work (running work finishes)        |
| `pnpm beta resume <org domain\|all>`             | Turn AI work back on                                      |
| `pnpm beta limit <org domain> <tokens\|none>`    | Monthly model token limit                                 |
| `pnpm beta events [days]`                        | Product funnel: events and organizations                  |

Sign-up is invite-only during the beta (`BETA_INVITE_ONLY`, on by default outside local).

Before the server is up, the website and its waitlist can run on Vercel by themselves
(`NEXT_PUBLIC_LANDING_ONLY=true`; waitlist requests go to `apps/dashboard/app/api/waitlist`
and the Postgres in `DATABASE_URL`). See [deploy/README.md §10](deploy/README.md).

## Logging conventions

- Use the logger from `@aiw/logger`; `console` is blocked by lint.
- Every line is JSON with `service`, `env`, `version`, and the current context:
  `request_id`, `org_id`, `task_id`, `execution_id`, `workflow_id`, `trace_id`.
- Wrap units of work in `withLogContext({...}, fn)`; add ids learned later with `addLogContext`.
- HTTP: one `request completed` line per request (method, route, status, duration).
  Responses carry `X-Request-Id`; errors are RFC 7807 problems that include `request_id`.
- Temporal: activities log `activity completed` / `activity failed` with workflow id,
  attempt and duration; workflow `log.*` calls flow into the same logger.
- Dashboard: API calls send `X-Request-Id`; error screens show the request or error id;
  browser errors are reported to `POST /v1/client-logs` and logged with `source=dashboard`.
- Secrets (`token`, `password`, `authorization`, `cookie`, ...) are redacted automatically.
  Never log message bodies or query parameters that may hold personal data.

## Dashboard design rules

Black, white and three greys (`gray-100`, `gray-300`, `gray-600`), plus one red used only
for errors and warnings (`red-600` for text, borders and icons, `red-50` for backgrounds).
No other colors exist in the theme (`apps/dashboard/app/globals.css`). Other states use
icons, weight and borders. Every data view handles loading (skeletons), empty
(`EmptyState`) and error (`ErrorState` with request id and retry) states.
