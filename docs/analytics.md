# Analytics: what Ontenure tracks

Ontenure tracks behaviour at two levels:

|               | Browser (dashboard and website)                                                             | Product (API and worker)                                                                      |
| ------------- | ------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------- |
| What          | Visits, clicks, sections seen, every action in the dashboard                                | What actually happened: an org created, an AI employee hired, a pull request merged           |
| Where it goes | Google Analytics 4, straight from the browser                                               | `platform.product_events` in our database, then forwarded to GA4 by the worker                |
| Consent       | Only after the visitor clicks **Allow analytics**. Before that, the Google tag isn't loaded | Always recorded: it's a record of product use, with ids only. Explained in the Privacy Policy |
| Code          | `apps/dashboard/lib/analytics.ts`, `components/analytics/analytics.tsx`                     | `packages/platform/src/events.ts`, `apps/worker/src/analytics.ts`                             |

**Never in an event:** names, emails, message or ticket text, code, repository names. Both
sides drop keys like `email`, `name`, `body` and `message`, and any value that looks like an
email address, whatever the caller passes. People are identified by internal ids:

- `user_id` is the member id.
- `org_id` is the organization id.

**Turning it on:** see [deploy/README.md](../deploy/README.md) step 9. Without GA settings,
nothing reaches Google, and product events are still stored. Read them with:

```bash
pnpm beta events 30
```

## The funnel

```
section_view / cta_click → waitlist_start → generate_lead (waitlist_joined)
  → login_start → signed_in → sign_up (org_created)
  → employee_hired → account_linked → tool_connected → repos_selected → repo_checked
  → message_handled → ticket_work_finished (pr_opened) → pr_merged
```

## Browser events

Every page sends `page_view`. The page path has ids replaced by `:id`, and the URL keeps only
the `utm_*`, `ref` and `gclid` query parameters.

| Event              | When                                                      | Parameters                                                                                          |
| ------------------ | --------------------------------------------------------- | --------------------------------------------------------------------------------------------------- |
| `cta_click`        | A call-to-action button on the website                    | `location` (hero, header, roles_frontend, roles_backend, closing, pricing, pricing_bottom), `label` |
| `section_view`     | A landing page section is 40% visible, once per page view | `section` (hero, tools, how_it_works, guardrails, roles, waitlist, closing, pricing, pricing_faq)   |
| `pricing_currency` | The currency switch on the pricing page                   | `currency` (USD, INR)                                                                               |
| `waitlist_start`   | First click into the waitlist form                        |                                                                                                     |
| `generate_lead`    | Waitlist request sent                                     | `team_size`, `source`                                                                               |
| `login_start`      | "Continue with Google"                                    | `method`                                                                                            |
| `login_failed`     | Sign-in came back with an error                           | `error_code`                                                                                        |
| `login` / `logout` | Developer sign-in, sign-out                               | `method`                                                                                            |
| `sign_up`          | Organization created in setup                             | `method`                                                                                            |
| `exception`        | A page crashed (error boundary)                           | `description` (the error type only)                                                                 |

Each dashboard action that changes something (any API call that isn't a GET) sends one event:

- If it succeeds, the named event below, or `app_action` with `action` = "METHOD /route".
- If it fails, `app_action_failed` with `action`, `event`, `status` and `error_code`.

| Event                                                                             | Action                                                          |
| --------------------------------------------------------------------------------- | --------------------------------------------------------------- |
| `employee_hired`                                                                  | Hire an AI employee                                             |
| `employee_profile_updated`                                                        | Edit an employee's profile                                      |
| `employee_state_changed`                                                          | Suspend, resume or terminate (`change`)                         |
| `company_email_set`                                                               | Set the employee's company email                                |
| `account_link_started`, `account_disconnected`, `onboarding_continued`            | Google account linking                                          |
| `integration_configured`                                                          | Set up Jira, a code host or Figma for the organization (`tool`) |
| `tool_connected`, `tool_disconnected`, `tool_settings_changed`, `tool_checked`    | An employee's own tool account (`tool`)                         |
| `repos_selected`, `repo_check_started`, `repo_setup_changed`, `repo_keys_changed` | Repositories                                                    |
| `person_added`, `person_updated`                                                  | People                                                          |
| `team_created`, `team_updated`, `team_deleted`                                    | Teams                                                           |
| `test_message_sent`                                                               | Inbox test message                                              |
| `memory_extracted`                                                                | "Extract now" on Memory                                         |
| `org_renamed`                                                                     | Settings                                                        |

To track a click anywhere, add attributes. No code needed:

- `data-track="event_name"`
- `data-track-foo="bar"`, which becomes the parameter `foo`

To track a section the first time it's seen, add `data-track-view="name"`. To track
something else, call `track('event_name', { ... })` from `@/lib/analytics`.

## Product events

Product events are recorded in the same database transaction as the change they describe. Most
come from the audit log, mapped in `packages/platform/src/events.ts`. The worker forwards them to
GA every minute:

- each event is sent once, and failed sends are retried up to 5 times;
- events older than 72 hours are not sent, because GA rejects them.

| Event                                                                                   | Source | Parameters                                                                                                       |
| --------------------------------------------------------------------------------------- | ------ | ---------------------------------------------------------------------------------------------------------------- |
| `waitlist_joined`                                                                       | web    | `team_size`, `source`, `has_use_case`. Once per email                                                            |
| `signed_in`                                                                             | web    | `method`                                                                                                         |
| `org_created`, `org_updated`                                                            | web    | `has_domain`                                                                                                     |
| `person_added`, `person_joined`                                                         | web    | `role`, `member_type`                                                                                            |
| `employee_hired`                                                                        | web    | `role_key`                                                                                                       |
| `employee_state_changed`                                                                | web    | `from`, `to`                                                                                                     |
| `account_link_started`, `account_linked`, `account_link_failed`, `account_disconnected` | web    | `provider`, `scopes`                                                                                             |
| `account_reauth_required`                                                               | worker |                                                                                                                  |
| `tool_connected`, `tool_updated`, `tool_disconnected`                                   | web    | `tool`, `can_act`                                                                                                |
| `repos_selected`                                                                        | web    | `repos`, `removed` (counts)                                                                                      |
| `repo_checked`                                                                          | worker | `status`, `stack`                                                                                                |
| `repo_setup_changed`, `repo_keys_added`, `team_created`                                 | web    |                                                                                                                  |
| `message_handled`                                                                       | worker | `channel`, `action` (reply, remember, …), `replies`, `work_queued`                                               |
| `code_question_answered`                                                                | worker | `agent`, `files` (count)                                                                                         |
| `ticket_work_finished`                                                                  | worker | `status` (done, failed, needs_input), `pr_opened`, `kind` (new, answered, revision), `host`, `rounds`, `seconds` |
| `pr_revision_requested`                                                                 | worker | `host`, `comments`, `revision`                                                                                   |
| `pr_merged`, `pr_closed_unmerged`                                                       | worker | `host`, `revisions`, `hours_open`                                                                                |

Every product event also carries `event_source`, `org_id` and, when it is about an AI
employee, `employee_id`.

Notes on what these cover today:

- `ticket_work_finished` is recorded for a QA engineer's runs too. `kind` is read from the
  run: a first QA run is `new`, a QA retest is `answered` and a developer's fix after failed
  QA is `revision`. There is no QA verdict parameter; the verdict is on the run
  (`code_sessions.qa_report`).
- Reconnecting an employee's Google account (to add Drive) records `account_link_started`
  but not `account_linked`.
- On the website-only deployment (`NEXT_PUBLIC_LANDING_ONLY=true`, deploy/README.md §10)
  there is no product database: the waitlist saves to its own table and records no
  `waitlist_joined`. The browser's `generate_lead` still counts it.

**How GA counts them:** an event a person caused is sent with their member id as `user_id`.
GA joins it to their browser visits by that id. An event the AI employee caused on its own is
keyed to the organization.

**Adding one:**

- An audited change: add its action to `FROM_AUDIT` in `packages/platform/src/events.ts`.
- Anything else: call `trackEvent(trx, { name, source, orgId, employeeId, properties, dedupeKey })`.

Names are snake_case, up to 40 characters. Up to 20 parameters per event.
