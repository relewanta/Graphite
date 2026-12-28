#!/usr/bin/env bash
set -euo pipefail
umask 077

state=${GRAPHITE_STATE_DIR:-/var/lib/graphite-stage7}
recipient=${GRAPHITE_AGE_RECIPIENT_FILE:-/etc/graphite-stage7/recipient}
mkdir -p "$state"
exec 9>"$state/backup.lock"
flock -n 9 || exit 0

snapshot=$(date -u +%s)
name="graphite-$(date -u -d "@$snapshot" +%Y%m%dT%H%M%SZ).dump.age"
archive="$state/$name"
if [[ -e "$archive" ]]; then
  echo 'Graphite backup: an archive already exists for this timestamp.' >&2
  exit 1
fi
partial=''
trap 'if [[ -n "$partial" ]]; then rm -f -- "$partial"; fi' EXIT

record() {
  printf '%s %s\n' "$snapshot" "$*" > "$state/backup.attempt.tmp"
  mv -f -- "$state/backup.attempt.tmp" "$state/backup.attempt"
}

record prepare
if ! docker compose run --rm --no-deps -T ops check-backup-target; then
  echo 'Graphite backup: unable to verify the database target.' >&2
  exit 1
fi

record dump
partial=$(mktemp "$state/.backup.XXXXXXXX")
set +e
docker compose exec -T db sh -ec 'exec pg_dump --format=custom --no-password --username "$POSTGRES_USER" --dbname "$POSTGRES_DB"' |
  age --encrypt --recipients-file "$recipient" > "$partial"
stages=("${PIPESTATUS[@]}")
set -e
if (( stages[1] != 0 )); then
  record encrypt
  echo 'Graphite backup: encryption failed.' >&2
  exit 1
fi
if (( stages[0] != 0 )); then
  echo 'Graphite backup: PostgreSQL dump failed.' >&2
  exit 1
fi
mv -f -- "$partial" "$archive"
partial=''

bytes=$(stat -c %s -- "$archive")
if (( bytes > 45 * 1024 * 1024 )); then
  record "oversize $bytes"
  echo 'Graphite backup: encrypted archive exceeds 45 MiB.' >&2
  systemctl --no-block start graphite-monitor.service || true
  exit 1
fi

record upload
for delay in 60 300 0; do
  if result=$(docker compose run --rm --no-deps -T -v "$state:/stage7:ro" ops upload "/stage7/$name" "$name") &&
    [[ "$result" =~ ^[1-9][0-9]*$ ]]; then
    printf '%s %s\n' "$snapshot" "$result" > "$state/backup.receipt.tmp"
    mv -f -- "$state/backup.receipt.tmp" "$state/backup.receipt"
    echo "Graphite backup delivered: $name"
    exit 0
  fi
  if [[ "$result" == permanent ]] || (( delay == 0 )); then break; fi
  if [[ "$result" =~ ^retry\ ([0-9]{1,6})$ ]]; then
    retry_after=${BASH_REMATCH[1]}
    if (( retry_after > 600 )); then break; fi
    if (( retry_after > delay )); then delay=$retry_after; fi
  fi
  sleep "$delay"
done

echo 'Graphite backup: delivery was not confirmed by Telegram.' >&2
exit 1
