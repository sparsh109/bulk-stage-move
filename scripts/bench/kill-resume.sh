#!/usr/bin/env bash
# Kill the worker with SIGKILL in the middle of a 50K bulk job, restart it, prove the job completes correctly.
#   npm run bench:kill -- [--docker | --local] [--kill-phase=move|snapshot] [--kill-at=N]
#                         [--restart=stalled|immediate] [--out=bench-results/x]
# --kill-phase=move (default): kill once movedCount >= kill-at (default 30000).
# --kill-phase=snapshot: kill during the snapshot phase once snapshottedCount >= kill-at (default 20000).
# --docker (default when Docker is available): `docker compose kill -s SIGKILL worker` / `docker compose start worker`.
# --restart=stalled (default): restart the worker only once the progress endpoint shows `stalled` (the DB lease
#          expired), as in the v2 benchmark. --restart=immediate: restart right after the kill; the new worker
#          then waits for BullMQ to redeliver the message (lock expiry + stalled check) and for the DB lease.
# The timeline at the end puts kill, BullMQ stall (message back to waiting/delayed), DB lease expiry, restart
# and resume on one clock (BullMQ state from scripts/bench/queue-watch.ts).
# --local: the script starts `node worker/dist/bootstrap.js` itself and kills it with `kill -9 <pid>`.
#          Requires: api running (API_URL, default http://localhost:3000), `npm run build` done, NO other worker
#          running against the same database. Extra worker env (e.g. BATCH_PAUSE_MS) is passed through.
set -euo pipefail
cd "$(dirname "$0")/../.."
[ -f .env ] && set -a && . ./.env && set +a

API=${API_URL:-http://localhost:3000}
WS=${WS:-11111111-1111-4111-8111-111111111111}
KILL_AT=""
KILL_PHASE=move
RESTART=stalled
OUT=""
MODE=""
for a in "$@"; do
  case "$a" in
    --docker) MODE=docker ;;
    --local) MODE=local ;;
    --kill-at=*) KILL_AT="${a#*=}" ;;
    --kill-phase=*) KILL_PHASE="${a#*=}" ;;
    --restart=*) RESTART="${a#*=}" ;;
    --out=*) OUT="${a#*=}" ;;
  esac
done
if [ -z "$MODE" ]; then
  if command -v docker >/dev/null 2>&1 && docker compose ps worker >/dev/null 2>&1; then MODE=docker; else MODE=local; fi
fi
case "$KILL_PHASE" in
  move) KILL_AT=${KILL_AT:-30000}; SUFFIX="" ;;
  snapshot) KILL_AT=${KILL_AT:-20000}; SUFFIX="-snapshot" ;;
  *) echo "--kill-phase must be move or snapshot" >&2; exit 2 ;;
esac
case "$RESTART" in stalled|immediate) ;; *) echo "--restart must be stalled or immediate" >&2; exit 2 ;; esac
[ "$RESTART" = immediate ] && SUFFIX="$SUFFIX-immediate"
# The queue as seen from this host: compose Redis (DB 0, prefix bulk) or the local REDIS_URL.
if [ "$MODE" = docker ]; then WATCH_REDIS="redis://localhost:${REDIS_HOST_PORT:-6379}/0"; else WATCH_REDIS="${REDIS_URL:-redis://localhost:6379}"; fi
if [ -n "$OUT" ]; then mkdir -p "$OUT"; exec > >(tee "$OUT/kill-resume$SUFFIX.txt") 2>&1; fi
WORKER_LOG="${OUT:-/tmp}/kill-resume$SUFFIX-worker.log"

now_ms() { node -e 'console.log(Date.now())'; }
progress() { curl -s "$API/bulk-jobs/$JOB" -H "X-Workspace-Id: $WS"; }
jget() { node -e "const j=JSON.parse(process.argv[1]); console.log(j[process.argv[2]])" "$1" "$2"; }
line() { node -e "const j=JSON.parse(process.argv[1]); if (!j.status) { console.log('API ERROR: ' + process.argv[1]); process.exit(0); } console.log(\`\${j.status.padEnd(10)} health=\${j.health.padEnd(8)} phase=\${String(j.phase).padEnd(12)} snap=\${j.snapshottedCount} moved=\${j.movedCount} skipped=\${j.skippedCount} remaining=\${j.remainingCount} attempt=\${j.attemptCount} lease=\${j.leaseExpiresAt}\`)" "$1"; }

WORKER_PID=""
start_worker() {
  if [ "$MODE" = docker ]; then docker compose start worker >/dev/null
  else
    node worker/dist/bootstrap.js >> "$WORKER_LOG" 2>&1 &
    WORKER_PID=$!
  fi
}
kill_worker() {
  if [ "$MODE" = docker ]; then docker compose kill -s SIGKILL worker >/dev/null
  else kill -9 "$WORKER_PID"; wait "$WORKER_PID" 2>/dev/null || true; fi
}
WATCH_PID=""
WATCH_LOG="${OUT:-/tmp}/kill-resume$SUFFIX-queue.log"
cleanup() {
  if [ "$MODE" = local ] && [ -n "$WORKER_PID" ]; then kill -TERM "$WORKER_PID" 2>/dev/null || true; fi
  if [ -n "$WATCH_PID" ]; then kill -TERM "$WATCH_PID" 2>/dev/null || true; fi
}
trap cleanup EXIT

curl -sf -o /dev/null "$API/opportunities?stage=qualified&limit=1" -H "X-Workspace-Id: $WS" \
  || { echo "api not reachable at $API" >&2; exit 1; }

echo "mode=$MODE kill_phase=$KILL_PHASE kill_at=$KILL_AT restart=$RESTART api=$API"
[ "$MODE" = local ] && start_worker

T0=$(now_ms)
SUB=$(curl -s -XPOST "$API/bulk-jobs" -H "X-Workspace-Id: $WS" -H 'content-type: application/json' \
  -d '{"filter":{"stage":"qualified","status":"open"},"targetStage":"proposal_sent"}')
JOB=$(jget "$SUB" jobId)
echo "submitted job $JOB total=$(jget "$SUB" totalCount)"
node --import tsx scripts/bench/queue-watch.ts --job="$JOB" --redis="$WATCH_REDIS" > "$WATCH_LOG" 2>&1 &
WATCH_PID=$!

worker_alive() { [ "$MODE" = docker ] || kill -0 "$WORKER_PID" 2>/dev/null; }
DEADLINE=$(( $(now_ms) + ${TIMEOUT_S:-600} * 1000 ))
check_deadline() { [ "$(now_ms)" -lt "$DEADLINE" ] || { echo "timed out after ${TIMEOUT_S:-600}s: $(progress)" >&2; exit 1; }; }

# 1. wait for the kill point: movedCount >= KILL_AT (move phase) or snapshottedCount >= KILL_AT while snapshotting
while :; do
  worker_alive || { echo "worker exited unexpectedly; see $WORKER_LOG" >&2; exit 1; }
  check_deadline
  P=$(progress)
  if [ "$KILL_PHASE" = snapshot ]; then
    [ "$(jget "$P" phase)" = snapshotting ] && [ "$(jget "$P" snapshottedCount)" -ge "$KILL_AT" ] && break
    [ "$(jget "$P" phase)" = moving ] && { echo "snapshot finished before kill point; lower --kill-at" >&2; exit 1; }
  else
    [ "$(jget "$P" movedCount)" -ge "$KILL_AT" ] && break
  fi
  [ "$(jget "$P" status)" = completed ] && { echo "job completed before kill point; lower --kill-at" >&2; exit 1; }
  sleep 0.05
done

# 2. SIGKILL
kill_worker
T_KILL=$(now_ms)
P=$(progress)
LEASE_AT_KILL=$(jget "$P" leaseExpiresAt)
echo "KILLED at +$(( (T_KILL - T0) )) ms: $(line "$P")"

# 3. progress while the worker is down: still `running` until the lease expires, then `stalled`.
#    Poll for at least 5 s and until `stalled` is observed (bounded by STALL_WAIT_S, default 60).
#    --restart=immediate skips this: the worker comes back at once.
STALLED_SEEN=""
STALLED_AT=""
i=0
while [ "$RESTART" = stalled ]; do
  i=$(( i + 1 ))
  P=$(progress)
  echo "  down +${i}s: $(line "$P")"
  [ "$(jget "$P" health)" = stalled ] && { STALLED_SEEN=1; STALLED_AT=${STALLED_AT:-$(now_ms)}; }
  [ "$i" -ge 5 ] && [ -n "$STALLED_SEEN" ] && break
  [ "$i" -ge "${STALL_WAIT_S:-60}" ] && { echo "health never became stalled within ${STALL_WAIT_S:-60}s" >&2; exit 1; }
  sleep 1
done
[ "$RESTART" = stalled ] && echo "STALLED observed after lease expiry"

# 4. restart. BullMQ redelivers the dead worker's message once its lock expired (stalled check); the new worker
#    claims it as soon as the DB lease has expired too (re-checking every LEASE_RECHECK_DELAY_MS until then).
start_worker
T_START=$(now_ms)
echo "RESTARTED worker after $(( T_START - T_KILL )) ms of downtime"

# 5. poll until completed
RESUMED=""
LAST_PRINT=0
while :; do
  P=$(progress)
  case "$P" in *'"error":{'*) echo "progress endpoint error: $P" >&2; exit 1 ;; esac
  if [ -z "$RESUMED" ] && [ $(( $(now_ms) - LAST_PRINT )) -ge 1000 ]; then
    echo "  restarted +$(( ($(now_ms) - T_START) / 1000 ))s: $(line "$P")"; LAST_PRINT=$(now_ms)
  fi
  [ -z "$STALLED_AT" ] && [ "$(jget "$P" health)" = stalled ] && STALLED_AT=$(now_ms)
  if [ -z "$RESUMED" ] && [ "$(jget "$P" health)" = running ] && [ "$(jget "$P" attemptCount)" -ge 2 ]; then
    RESUMED=$(now_ms); echo "RESUMED (re-claimed, attempt $(jget "$P" attemptCount)) $(( RESUMED - T_START )) ms after restart"
  fi
  [ "$(jget "$P" status)" = completed ] && break
  [ "$(jget "$P" status)" = failed ] && { echo "job FAILED: $P" >&2; exit 1; }
  worker_alive || { echo "restarted worker exited unexpectedly" >&2; exit 1; }
  check_deadline
  sleep 0.2
done
T_DONE=$(now_ms)
echo "COMPLETED: $(line "$P")"
echo "time_to_resume_after_restart_ms=$(( ${RESUMED:-$T_DONE} - T_START ))"
echo "kill_to_resume_ms=$(( ${RESUMED:-$T_DONE} - T_KILL ))"
echo "total_wall_clock_ms=$(( T_DONE - T0 ))"

# Timeline, ms after the kill. BullMQ stall = the dead worker's message leaves `active` (a stalled check moved it
# back after its lock expired). DB lease expiry = leaseExpiresAt at the kill (DB clock).
kill -TERM "$WATCH_PID" 2>/dev/null || true; wait "$WATCH_PID" 2>/dev/null || true; WATCH_PID=""
BULL_STALL=$(awk -v k="$T_KILL" '$1 > k && $3 != "" && $3 != "stalled=0" { print $1; exit }' "$WATCH_LOG")
LEASE_MS=$(node -e 'const t=Date.parse(process.argv[1]); console.log(Number.isNaN(t) ? "" : t)' "$LEASE_AT_KILL")
rel() { if [ -n "$1" ]; then echo "+$(( $1 - T_KILL )) ms"; else echo "n/a"; fi; }
echo "TIMELINE (restart=$RESTART):"
echo "  kill                       +0 ms"
echo "  worker restarted           $(rel "$T_START")"
echo "  BullMQ stall (redelivery)  $(rel "$BULL_STALL")"
echo "  DB lease expiry            $(rel "$LEASE_MS")"
echo "  stalled observed (API)     $(rel "$STALLED_AT")"
echo "  resumed (attempt 2)        $(rel "$RESUMED")"
echo "  completed                  $(rel "$T_DONE")"
echo "queue states after the kill:"
awk -v k="$T_KILL" '$1 > k { printf "  %+7d ms  %s %s %s\n", $1 - k, $2, $3, $4 }' "$WATCH_LOG"

# 6. correctness proof
echo "verify-job.sql:"
if [ "$MODE" = docker ]; then
  docker compose exec -T postgres psql -U postgres -d bulk -v job_id="$JOB" -f - < scripts/verify-job.sql
else
  psql "$DATABASE_URL" -v job_id="$JOB" -f scripts/verify-job.sql
fi
