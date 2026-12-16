#!/bin/sh
# Nightly database backup to Cloudflare R2 (cron, see README). Keeps 14 days locally; R2 keeps
# what its lifecycle rule says (30 days suggested). Needs rclone with a remote named "r2".
set -eu
cd "$(dirname "$0")/.."
. deploy/.env
STAMP=$(date -u +%Y%m%dT%H%M%SZ)
FILE=/srv/ontenure/backups/ontenure-$STAMP.sql.gz
LOG_TAG=ontenure-backup

docker compose -f deploy/docker-compose.yml --env-file deploy/.env exec -T postgres \
  pg_dump -U postgres --format=plain --no-owner ai_workforce | gzip -9 > "$FILE"
SIZE=$(stat -c %s "$FILE")
if [ "$SIZE" -lt 1024 ]; then
  logger -t "$LOG_TAG" "backup too small ($SIZE bytes): $FILE"
  sh deploy/alert.sh "Database backup failed: the dump is only $SIZE bytes"
  exit 1
fi
if [ -n "${R2_BUCKET:-}" ]; then
  rclone copyto "$FILE" "r2:$R2_BUCKET/db/$(basename "$FILE")" \
    || { sh deploy/alert.sh "Database backup made, but the upload to R2 failed"; exit 1; }
fi
find /srv/ontenure/backups -name 'ontenure-*.sql.gz' -mtime +14 -delete
logger -t "$LOG_TAG" "backup ok: $FILE ($SIZE bytes)"
