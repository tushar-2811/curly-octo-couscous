# Running Ontenure for the private beta

One server with Docker, behind a Cloudflare Tunnel. Nothing on the server is open to the
internet except SSH. Cloudflare sends `https://ontenure.tech` through the tunnel to the
dashboard, which forwards `/api` to the API inside Docker.

```
Cloudflare (DNS, TLS, tunnel)
  └─ cloudflared ─▶ dashboard:3000 ─▶ web:4000 ─▶ postgres, temporal
                                      worker ─▶ temporal, postgres, Docker (work containers on aiw-work)
```

## What you need

- A server: Ubuntu 24.04, 4 vCPU, 16 GB RAM, 160 GB disk or more. The plan is a Hostinger
  KVM 4 (4 vCPU, 16 GB RAM, 200 GB NVMe): choose plain Ubuntu 24.04 and add an SSH key.
  Each piece of ticket work runs containers with 2 CPUs and 4 GB, so this fits about two at
  a time.
- `ontenure.tech` on Cloudflare (nameservers moved to Cloudflare).
- A Google OAuth client (Web application) with this redirect URI:
  `https://ontenure.tech/api/v1/oauth/google/callback`.
  In the same Google Cloud project, enable the Google Drive API and add the
  `https://www.googleapis.com/auth/drive.file` scope to the OAuth consent screen: employees
  keep their work evidence (screenshots, reports, QA tests) in their own Drive.
- For Google Chat and Gmail: a Pub/Sub topic (publishers `chat-api-push@system.gserviceaccount.com`
  and `gmail-api-push@system.gserviceaccount.com`), a pull subscription on it, and a service
  account (`ontenure-events`) with **Pub/Sub Subscriber on that subscription only** and a
  JSON key. The worker reads every company's events with it, so customers need no access
  to our Cloud project.
- Optional: a Cloudflare R2 bucket for backups, and an incoming webhook (Google Chat, Slack
  or Discord) for alerts.

## 1. Server

```bash
ssh root@SERVER
adduser ontenure && usermod -aG sudo ontenure
git clone https://github.com/tushar-2811/curly-octo-couscous.git /srv/ontenure/app
cd /srv/ontenure/app && git checkout main
sudo sh deploy/setup.sh
```

`setup.sh` installs Docker, creates `/srv/ontenure/work` (checkouts) and
`/srv/ontenure/backups`, and creates the `aiw-work` network with its firewall rules: work
containers reach the internet to install dependencies, but not the server, its database,
private networks or the cloud metadata address. It also turns on `ufw` with only SSH allowed.

## 2. Cloudflare Tunnel

1. Cloudflare dashboard → Zero Trust → Networks → Tunnels → Create a tunnel →
   Cloudflared. Name it `ontenure`.
2. Copy the token from the Docker command it shows (the long value after `--token`).
3. Public hostnames: add `ontenure.tech` → `HTTP` → `dashboard:3000`. Add `www.ontenure.tech`
   the same way, or redirect it with a rule.
4. SSL/TLS → set to Full. Turn on "Always Use HTTPS".

## 3. Settings

Fill in `deploy/.env` (setup.sh copied it from `deploy/.env.example`; it is git-ignored):

```bash
openssl rand -hex 24      # POSTGRES_PASSWORD (hex: it goes into a database URL, where / and + break)
openssl rand -hex 32      # SESSION_SECRET
openssl rand -base64 32   # TOKEN_ENCRYPTION_KEY
getent group docker | cut -d: -f3   # DOCKER_GID
```

Keep a copy of `TOKEN_ENCRYPTION_KEY` in a password manager: database backups are no use
for linked accounts without it.

The event queue's service account key goes next to the settings, not in them. From your
own computer:

```bash
scp ~/Downloads/ontenure-events-*.json root@SERVER:/srv/ontenure/secrets/google-events.json
```

Then on the server, so only the worker's user can read it:

```bash
chown 1000:1000 /srv/ontenure/secrets/google-events.json && chmod 600 /srv/ontenure/secrets/google-events.json
```

Delete the downloaded copy afterwards, or keep it only in a password manager. The worker
logs `google events are read as the service account` when it starts; if the file is
missing or wrong it logs an error instead and Chat and Gmail stay off.

## 4. Start

```bash
cd /srv/ontenure/app
docker compose -f deploy/docker-compose.yml --env-file deploy/.env up -d --build
docker compose -f deploy/docker-compose.yml --env-file deploy/.env ps
```

Migrations run first, on every `up`. Open `https://ontenure.tech`: the website with the
waitlist. `https://ontenure.tech/sign-in` shows "Continue with Google".

Check that the coding agent can start its sandbox inside the worker (it needs the user
namespaces `setup.sh` allows; without them every piece of ticket work fails):

```bash
docker compose -f deploy/docker-compose.yml --env-file deploy/.env exec -T worker sh -c \
  'c=$(ls /app/node_modules/@openai/codex-linux-*/vendor/*/bin/codex | head -1); mkdir -p /tmp/sbx && cd /tmp/sbx && "$c" sandbox -- true && echo "sandbox ok"'
```

It prints `sandbox ok`. If it says `bwrap: No permissions to create a new namespace`, run
`sudo sysctl --system` (or reboot) and try again.

Updating later:

```bash
git pull && docker compose -f deploy/docker-compose.yml --env-file deploy/.env up -d --build
```

## 5. Letting people in

Sign-up is invite-only: anyone can sign in with Google, but only approved emails or company
domains can create an organization. People an admin adds to an organization can always join.

```bash
alias ops='docker compose -f deploy/docker-compose.yml --env-file deploy/.env run --rm tools pnpm --silent beta'
ops list                       # who asked on the website
ops approve @acme.com          # anyone at acme.com may create their organization
ops approve jane@acme.com      # or one person
ops decline spam@example.com
```

Approving doesn't send an email. Write to them yourself: "You're in. Sign in at
https://ontenure.tech/sign-in with your work Google account."

## 6. Guardrails: off switch and spend

Each organization has a monthly limit of 50 million model tokens. When it's reached, its AI
employees take on no new model or coding work until the next month (UTC), and the inbox says
why. Runs already going finish.

```bash
ops orgs                               # tokens used this month, limits, paused
ops limit acme.com 100000000           # raise or lower a limit (or: none)
ops pause acme.com "billing question"  # off switch for one organization
ops pause all "incident"               # off switch for everyone
ops resume all
```

To stop everything at once, including runs in progress:
`docker compose -f deploy/docker-compose.yml --env-file deploy/.env stop worker`.

## 7. Backups and alerts

```bash
sudo apt-get install -y rclone && rclone config   # a remote named "r2" (S3, Cloudflare R2)
sudo crontab -e
```

```
15 * * * *  sh /srv/ontenure/app/deploy/backup.sh
*/5 * * * * sh /srv/ontenure/app/deploy/check.sh
```

- `backup.sh`: an hourly database dump (at most an hour of data lost), kept 14 days on the
  server and copied to R2. Set a 30-day lifecycle rule on the bucket. Restore one to a
  scratch database once, to know the backups work.
- `check.sh`: every 5 minutes, checks that the site answers, that every service is running
  and healthy, and that the worker isn't logging many errors. It alerts once when something
  breaks and once when it recovers.

Restore a backup to a fresh database:

```bash
gunzip -c /srv/ontenure/backups/ontenure-STAMP.sql.gz | \
  docker compose -f deploy/docker-compose.yml --env-file deploy/.env exec -T postgres psql -U postgres ai_workforce
```

Try a restore once before the beta starts.

## 8. Logs

```bash
docker compose -f deploy/docker-compose.yml --env-file deploy/.env logs -f --since 10m web worker
```

Logs are JSON, one line per event, with `request_id`, `org_id` and `member_id`. Each
container keeps 100 MB of logs.

## 9. Analytics (Google Analytics 4)

Optional: without it, product events are still stored (`pnpm beta events`). The full event
list is in [docs/analytics.md](../docs/analytics.md).

1. In [Google Analytics](https://analytics.google.com), create a property for ontenure.tech and
   a **Web** data stream for `https://ontenure.tech`. Copy its measurement id (`G-…`).
2. In the data stream: **Measurement Protocol API secrets → Create**. Copy the secret.
3. Put both in `deploy/.env` (`GA_MEASUREMENT_ID`, `GA_API_SECRET`). Then rebuild the dashboard,
   because the id is built in, and restart the worker:

   ```bash
   docker compose -f deploy/docker-compose.yml --env-file deploy/.env up -d --build dashboard worker
   ```

4. In GA → Admin, to match the Privacy Policy:
   - **Data collection**: Google signals **off**.
   - **Data retention**: event data **14 months**.
5. Mark these as **key events**: `generate_lead`, `sign_up`, `employee_hired`, `tool_connected`,
   `ticket_work_finished`, `pr_merged`.
6. Register **custom dimensions** (Admin → Custom definitions), event-scoped unless noted:
   `location`, `label`, `section`, `action`, `error_code`, `tool`, `role_key`, `status`,
   `channel`, `event_source`, `org_id`, `employee_id`, and user-scoped `org_id` and `member_role`.

Check it: open the site, allow analytics in the banner, and watch GA → Reports → Realtime. The
worker logs `product events forwarded to Google Analytics` every minute while events flow.

## 10. Website only, on Vercel (before the server is up)

The landing page, Terms, Privacy and the waitlist can run on Vercel by themselves. With
`NEXT_PUBLIC_LANDING_ONLY=true` the dashboard hides Sign in, sends every app page back to `/`,
drops the `/api/v1` proxy, and saves waitlist requests itself (`app/api/waitlist`) to the
Postgres in `DATABASE_URL`. It creates `platform.beta_waitlist` on first use, with the same
columns as migration 0031, so the rows can be copied into the main database later.

1. Vercel → Add New → Project → import the repository. **Root Directory**: `apps/dashboard`.
   Leave the build and install commands as they are.
2. Environment variables (Production and Preview):

   | Name                            | Value          |
   | ------------------------------- | -------------- |
   | `NEXT_PUBLIC_LANDING_ONLY`      | `true`         |
   | `NEXT_PUBLIC_GA_MEASUREMENT_ID` | `G-PSKDHSZ3TM` |
   | `APP_ENV`                       | `production`   |
   | `ENABLE_EXPERIMENTAL_COREPACK`  | `1`            |
   | `HUSKY`                         | `0`            |

3. Project → Storage → Create Database → **Neon**, region closest to your visitors, connected
   to Production and Preview. This adds `DATABASE_URL` for you; don't copy it anywhere else.
4. Settings → Build and Deployment → Node.js Version **22.x**, then redeploy.
5. Check it: send the form on the live site, then Storage → your database → Open in Neon →
   Tables → `beta_waitlist`. Each request is one JSON log line (`beta access requested`) in
   Vercel → Logs; failures are `waitlist_save_failed` / `waitlist_not_configured` errors.

The per-IP limit (5 a minute) is kept in memory, so on Vercel it holds per running instance
only; the hidden form field and the unique email keep bots and repeats out of the list.
