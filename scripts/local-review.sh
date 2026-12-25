#!/bin/bash
# Run the whole thing on this Mac for a look: database, API, site and admin panel.
#
#   scripts/local-review.sh start     then open http://127.0.0.1:4312 (site) and
#                                     http://127.0.0.1:4311 (admin panel)
#   scripts/local-review.sh stop      stops only what start started
#   scripts/local-review.sh status
#
# Same data and env files as scripts/dev-db.sh (~/.notchos-dev), with one difference: the
# database listens on 127.0.0.1:3317, because 3307 is often taken by something else on this
# Mac. Do not run it together with scripts/dev-db.sh: both use the same data dir.
# Pending migrations are applied to notchos_dev, as `npm run db:migrate` would.

set -euo pipefail
umask 077

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# shellcheck source=lib/dev-common.sh
. "$SCRIPT_DIR/lib/dev-common.sh"
REPO_DIR="$(cd "$SCRIPT_DIR/.." && pwd)"

REVIEW_DB_PORT="3317"
PIDS="$DB_RUN_DIR/local-review.pids"
LOGS="$DB_LOG_DIR"

listening() { lsof -nP -iTCP:"$1" -sTCP:LISTEN >/dev/null 2>&1; }

wait_for() { # port name
  local i=0
  while [ "$i" -lt 120 ]; do
    listening "$1" && return 0
    sleep 0.25; i=$((i + 1))
  done
  echo "$2 did not come up on port $1 (see $LOGS)" >&2
  return 1
}

launch() { # name logfile dir command...
  local name="$1" log="$2" dir="$3"; shift 3
  (
    cd "$dir" || exit 1
    nohup "$@" >"$log" 2>&1 </dev/null &
    echo "$name $!" >>"$PIDS"
  )
}

start() {
  [ -d "$DB_DATADIR/mysql" ] || { echo "No dev database yet: run scripts/dev-db.sh start once first." >&2; exit 1; }
  [ -s "$PIDS" ] && { echo "Already started (see status). Run stop first." >&2; exit 1; }
  for port in "$REVIEW_DB_PORT" 4310 4311 4312; do
    listening "$port" && { echo "Port $port is already in use." >&2; exit 1; }
  done
  mkdir -p "$DB_RUN_DIR" "$LOGS" "$DB_TMP_DIR"
  : >"$PIDS"

  launch db "$LOGS/review-db.out" "$REPO_DIR" "$MARIADB_BIN/mariadbd" --no-defaults \
    --datadir="$DB_DATADIR" --port="$REVIEW_DB_PORT" --bind-address=127.0.0.1 \
    --socket="$DB_SOCKET" --pid-file="$DB_PID_FILE" --log-error="$DB_ERROR_LOG" \
    --basedir="$MARIADB_BASEDIR" --tmpdir="$DB_TMP_DIR" \
    --character-set-server=utf8mb4 --collation-server=utf8mb4_unicode_ci \
    --default-time-zone=+00:00 --skip-name-resolve --local-infile=0
  wait_for "$REVIEW_DB_PORT" "MariaDB"

  export DB_PORT="$REVIEW_DB_PORT"
  # Behave like the live server (which sits behind a proxy): the local DEV checkout, which
  # gives out keys without payment, is off, so the pricing page looks as visitors see it.
  # REVIEW_DEV_CHECKOUT=1 scripts/local-review.sh start   keeps the DEV checkout instead.
  if [ "${REVIEW_DEV_CHECKOUT:-0}" != "1" ]; then export TRUST_PROXY=loopback; fi
  (cd "$REPO_DIR/api" && npm run --silent db:migrate)

  launch api "$LOGS/review-api.log" "$REPO_DIR/api" node src/server.ts
  wait_for 4310 "API"
  launch site "$LOGS/review-site.log" "$REPO_DIR/site" env ASTRO_TELEMETRY_DISABLED=1 node node_modules/astro/bin/astro.mjs dev
  launch admin "$LOGS/review-admin.log" "$REPO_DIR/admin" node node_modules/vite/bin/vite.js
  wait_for 4312 "Site"
  wait_for 4311 "Admin panel"
  # astro dev hands the port to a second process of its own; note it so stop reaches it too.
  for port in 4312 4311; do
    for pid in $(lsof -nP -t -iTCP:"$port" -sTCP:LISTEN); do
      grep -q " $pid\$" "$PIDS" || echo "listener-$port $pid" >>"$PIDS"
    done
  done

  echo "Site         http://127.0.0.1:4312"
  echo "Admin panel  http://127.0.0.1:4311"
  echo "API          http://127.0.0.1:4310   (database notchos_dev on 127.0.0.1:$REVIEW_DB_PORT)"
}

stop() {
  [ -s "$PIDS" ] || { echo "Nothing to stop."; return 0; }
  # Last started first, so the database goes down after the API.
  tail -r "$PIDS" | while read -r name pid; do
    kill -TERM "$pid" 2>/dev/null || true
    echo "stopped $name ($pid)"
  done
  local i=0
  while listening "$REVIEW_DB_PORT" && [ "$i" -lt 80 ]; do sleep 0.25; i=$((i + 1)); done
  : >"$PIDS"
}

status() {
  for pair in "$REVIEW_DB_PORT:database" "4310:API" "4312:site" "4311:admin panel"; do
    if listening "${pair%%:*}"; then echo "${pair#*:}: running on ${pair%%:*}"; else echo "${pair#*:}: stopped"; fi
  done
}

case "${1:-}" in
  start) start ;;
  stop) stop ;;
  status) status ;;
  *) sed -n '2,7p' "${BASH_SOURCE[0]}" | sed 's/^# \{0,1\}//'; exit 2 ;;
esac
