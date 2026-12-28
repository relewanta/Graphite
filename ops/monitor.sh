#!/usr/bin/env bash
set -euo pipefail
umask 077

state=${GRAPHITE_STATE_DIR:-/var/lib/graphite-stage7}
mkdir -p "$state"
exec 9>"$state/monitor.lock"
flock -n 9 || exit 0
if [[ ! -s "$state/started" ]]; then
  date -u +%s > "$state/started.tmp"
  mv -f -- "$state/started.tmp" "$state/started"
fi

heartbeat=$(docker compose exec -T worker stat -c %Y /tmp/graphite-worker-heartbeat 2>/dev/null) || heartbeat=0
admin_heartbeat=$(docker compose exec -T worker stat -c %Y /tmp/graphite-admin-heartbeat 2>/dev/null) || admin_heartbeat=0
exec docker compose run --rm --no-deps -T -v "$state:/stage7" ops monitor "$heartbeat" "$admin_heartbeat"
