#!/bin/sh
# Send one alert line to ALERT_WEBHOOK_URL (a Google Chat, Slack or Discord incoming webhook).
set -eu
cd "$(dirname "$0")/.."
. deploy/.env
TEXT="[Ontenure $(hostname)] $1"
logger -t ontenure-alert "$TEXT"
[ -n "${ALERT_WEBHOOK_URL:-}" ] || exit 0
BODY=$(printf '%s' "$TEXT" | sed 's/\\/\\\\/g; s/"/\\"/g')
curl -fsS -m 15 -H 'content-type: application/json' \
  -d "{\"text\":\"$BODY\",\"content\":\"$BODY\"}" "$ALERT_WEBHOOK_URL" >/dev/null
