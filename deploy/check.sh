#!/bin/sh
# Every 5 minutes (cron): is the site up, and is every service running and healthy? Alerts on
# a change only (down, then recovered), so a long outage sends two messages, not hundreds.
set -u
cd "$(dirname "$0")/.."
. deploy/.env
STATE=/srv/ontenure/.check-state
problems=""

code=$(curl -s -o /dev/null -w '%{http_code}' -m 20 "https://$DOMAIN/api/v1/auth/methods" || echo 000)
[ "$code" = "200" ] || problems="$problems site answered $code;"

for svc in postgres temporal web worker dashboard cloudflared; do
  status=$(docker compose -f deploy/docker-compose.yml --env-file deploy/.env ps --format '{{.State}} {{.Health}}' "$svc" 2>/dev/null | head -1)
  case "$status" in
    "running "|"running healthy") ;;
    *) problems="$problems $svc is ${status:-missing};" ;;
  esac
done

# Errors logged by the worker in the last 5 minutes (it logs every failed run as an error).
errors=$(docker compose -f deploy/docker-compose.yml --env-file deploy/.env logs --since 5m worker 2>/dev/null | grep -c '"level":"error"' || true)
[ "${errors:-0}" -lt 10 ] || problems="$problems worker logged $errors errors in 5 minutes;"

last=$(cat "$STATE" 2>/dev/null || echo ok)
if [ -n "$problems" ]; then
  [ "$last" = "ok" ] && sh deploy/alert.sh "Problem:$problems"
  echo down > "$STATE"
else
  [ "$last" = "down" ] && sh deploy/alert.sh "Recovered: everything is running."
  echo ok > "$STATE"
fi
