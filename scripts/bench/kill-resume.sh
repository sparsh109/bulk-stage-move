#!/usr/bin/env bash
# Kill the worker with SIGKILL in the middle of a 50K bulk job, restart it, prove the job completes correctly.
#   npm run bench:kill -- [--docker | --local] [--kill-phase=move|snapshot] [--kill-at=N] [--out=bench-results/x]
# --kill-phase=move (default): kill once movedCount >= kill-at (default 30000).
# --kill-phase=snapshot: kill during the snapshot phase once snapshottedCount >= kill-at (default 20000).
# --docker (default when Docker is available): `docker compose kill -s SIGKILL worker` / `docker compose start worker`.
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
OUT=""
MODE=""
for a in "$@"; do
  case "$a" in
    --docker) MODE=docker ;;
    --local) MODE=local ;;
    --kill-at=*) KILL_AT="${a#*=}" ;;
    --kill-phase=*) KILL_PHASE="${a#*=}" ;;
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
cleanup() { if [ "$MODE" = local ] && [ -n "$WORKER_PID" ]; then kill -TERM "$WORKER_PID" 2>/dev/null || true; fi; }
trap cleanup EXIT

curl -sf -o /dev/null "$API/opportunities?stage=qualified&limit=1" -H "X-Workspace-Id: $WS" \
  || { echo "api not reachable at $API" >&2; exit 1; }

echo "mode=$MODE kill_phase=$KILL_PHASE kill_at=$KILL_AT api=$API"
[ "$MODE" = local ] && start_worker

T0=$(now_ms)
SUB=$(curl -s -XPOST "$API/bulk-jobs" -H "X-Workspace-Id: $WS" -H 'content-type: application/json' \
  -d '{"filter":{"stage":"qualified","status":"open"},"targetStage":"proposal_sent"}')
JOB=$(jget "$SUB" jobId)
echo "submitted job $JOB total=$(jget "$SUB" totalCount)"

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
echo "KILLED at +$(( (T_KILL - T0) )) ms: $(line "$P")"

# 3. progress while the worker is down: still `running` until the lease expires, then `stalled`.
#    Poll for at least 5 s and until `stalled` is observed (bounded by STALL_WAIT_S, default 60).
STALLED_SEEN=""
i=0
while :; do
  i=$(( i + 1 ))
  P=$(progress)
  echo "  down +${i}s: $(line "$P")"
  [ "$(jget "$P" health)" = stalled ] && STALLED_SEEN=1
  [ "$i" -ge 5 ] && [ -n "$STALLED_SEEN" ] && break
  [ "$i" -ge "${STALL_WAIT_S:-60}" ] && { echo "health never became stalled within ${STALL_WAIT_S:-60}s" >&2; exit 1; }
  sleep 1
done
echo "STALLED observed after lease expiry"

# 4. restart. The dead worker's lease has already expired, so the new worker re-claims on its next poll.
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

# 6. correctness proof
echo "verify-job.sql:"
if [ "$MODE" = docker ]; then
  docker compose exec -T postgres psql -U postgres -d bulk -v job_id="$JOB" -f - < scripts/verify-job.sql
else
  psql "$DATABASE_URL" -v job_id="$JOB" -f scripts/verify-job.sql
fi
