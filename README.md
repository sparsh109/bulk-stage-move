# Bulk Stage Move

A CRM "Opportunities" backend (Express 5 + TypeScript + PostgreSQL) with one feature that matters: moving up
to **50,000** opportunities to another pipeline stage **in the background** — idempotent, resumable after a
crash, observable, correct under concurrent manual edits, and isolated from other workspaces.

Jobs are **dispatched through BullMQ (Redis)**, and **Postgres owns them**: the claim, the lease, the fencing
token, both cursors and every counter live in the database. Redis only says "this job id may be runnable";
losing Redis data loses no work, because a leader sweep re-dispatches every claimable job from Postgres.

- **Design and trade-offs:** [DESIGN.md](DESIGN.md)
- **Measured results:** [BENCHMARKS.md](BENCHMARKS.md)
- **Test parity (polling v2 → BullMQ v3, and NestJS v1 → Express v2):** [docs/test-parity.md](docs/test-parity.md)
- **BullMQ change plan and risks:** [docs/bullmq-plan.md](docs/bullmq-plan.md)

**Why Express 5:** v1 was NestJS. Express 5 was chosen for explicit wiring and less framework magic in a
correctness-focused service. Every dependency is constructed in one visible composition root
(`api/src/bootstrap.ts`, `worker/src/bootstrap.ts`). There are no decorators or reflection, and tests build the
same app that production runs.

## Requirements

- Docker with Compose v2, **or**
- Node.js 20+, PostgreSQL (16 recommended; tested locally on 14.19 — see *Environment notes*) and Redis 7
  (tested locally on 7.2.5). The recovery tests also start their own throwaway Redis, so the `redis-server`
  binary must be on `PATH` (or set `REDIS_SERVER_BIN`).

## Structure

npm workspaces, one TypeScript project reference per package (`tsc -b shared api worker scripts`):

```
shared/    @bulk/shared   migrations, ALL SQL (src/repositories), domain types and rules, logger, errors,
                          @bulk/shared/messaging (BullMQ queue, payload, dispatcher, Redis connections)
api/       @bulk/api      Express 5: routes → controllers → services → repositories; middlewares; zod schemas
worker/    @bulk/worker   plain Node: BullMQ consumer, processor (claim by id), snapshot and move phases,
                          leader sweep, lifecycle
scripts/   @bulk/scripts  migrate, seed, setup-local.sh, verify-job.sql, benchmarks (bench/)
```

Import rules, enforced by ESLint (`npm run lint`):

- `shared` imports no other package. `api`, `worker` and `scripts` import only `shared`, never each other.
- Controllers, routes and domains never import repositories: they go through a service.
- Domains (`*/src/domains`) are pure: no `pg`, `express`, `fs` or network modules, and no implicit clock
  (`Date.now()` / `new Date()`). Time is passed in.
- No `console.*` in any `src/`: logging goes through pino. `process.env` is read only in each package's
  `config/env.ts`, which validates it with zod at startup.

## Quick start (one command)

```bash
docker compose up --build
```

This starts Postgres and Redis (`redis:7-alpine`, append-only file on), applies migrations, seeds the
**small** dataset, then starts `api` (port 3000) and `worker`. The `test` service runs the full suite against
`bulk_test` and Redis DB 2, and exits with its status. The API and worker keep running; check the outcome with
`docker compose ps -a` (`test` → `Exited (0)`).

```bash
docker compose run --rm test          # re-run the tests
docker compose up --scale worker=3    # more workers: BullMQ spreads messages, Postgres decides ownership
docker compose down -v                # stop and delete the database and Redis volumes
```

**Host ports.** If 5432, 3000 or 6379 are already taken on your machine, set the published ports.
Containers always talk to each other on `postgres:5432` and `redis:6379`, so nothing else changes:

| Variable | Default | Publishes |
|---|---|---|
| `PG_HOST_PORT` | `5432` | Postgres → `localhost:$PG_HOST_PORT` |
| `API_HOST_PORT` | `3000` | API → `localhost:$API_HOST_PORT` |
| `REDIS_HOST_PORT` | `6379` | Redis → `localhost:$REDIS_HOST_PORT` |

```bash
PG_HOST_PORT=5433 API_HOST_PORT=3100 REDIS_HOST_PORT=6380 docker compose up --build
```

Each service has its own image (`api/Dockerfile`, `worker/Dockerfile`, `scripts/Dockerfile` for `migrate` and
`seed`; build context = repo root). `Dockerfile.test` runs the suite. The `seed` service runs with
`--if-empty`. Compose re-runs it every time `api` or `worker` is (re)started, for example by
`docker compose start worker`, and it never touches existing data.

**Verified** (BullMQ version, 2026-12-23) with a clean `docker compose down -v --remove-orphans` followed by
`PG_HOST_PORT=5433 API_HOST_PORT=3100 REDIS_HOST_PORT=6380 docker compose up --build`. Postgres and Redis
became healthy, `migrate` and `seed` exited 0, `api` (healthy) and `worker` came up, and `test` passed 232/232
with exit 0, then again with `docker compose run --rm test` (76 s, exit 0). Also verified
against the containers:

- Submit → picked up through the queue 54 ms later → completed; identical resubmit → 202, same `jobId`,
  `Idempotent-Replayed: true`. `verify-job.sql` 12/12.
- `kill-resume.sh --docker`: SIGKILL mid-job → `stalled` once the 30 s lease expired → worker restarted →
  BullMQ redelivered the message 15 s after the restart (the new worker's second stalled check) → resumed on
  attempt 2 without redoing batches →
  completed, `verify-job.sql` 12/12.
- `docker compose stop worker` mid-job: exit code 0 in 222 ms, the batch committed, the lease released and the
  message handed back as `delayed`; after `start` the job completed on attempt 2.
- `docker compose restart redis` mid-job: the running job completed on attempt 1, and a job submitted right
  after the restart was dispatched and completed. Worker and API logged one `ENOTFOUND` each while the
  container was down and reconnected by themselves.
- `docker compose up --scale worker=3` with 7 jobs in 6 workspaces (two in one): 6 ran in parallel, never
  more than one per workspace; the second job of the busy workspace started after the first finished. All 7
  pass `verify-job.sql`.
- Earlier (Express v2, polling): `docker compose stop api` with a request in flight: 503 + `Retry-After` on
  open connections, the in-flight request completed with 200, then `drained` → `pool_closed` → exit 0.

Machine: Apple M1 (8 cores, 16 GiB), macOS 26.5.1, Colima 0.10.3 (4 CPU / 6 GiB VM), Docker 29.10.2
client / 29.5.2 engine, Docker Compose 5.8.1.

## Local without Docker

```bash
npm run setup            # Node check, npm ci, Postgres DBs bulk + bulk_test, Redis, write .env, migrate, seed small
npm test                 # full suite (real Postgres, --runInBand)
npm run build            # tsc -b shared api worker scripts
npm run start:api        # PORT from .env / env, default 3000
npm run start:worker     # in another terminal
npm run lint && npm run typecheck
```

`npm run setup` is idempotent. It uses, in order:

1. The server of the `DATABASE_URL` already in `.env`, if it answers. Missing `bulk` / `bulk_test` databases
   are created, for example after a `dropdb`.
2. Docker (`docker compose up -d postgres`) on host port `PG_HOST_PORT` (default 5432), only if that port is
   free.
3. A local server on `localhost:5432` (creates `bulk` and `bulk_test` for `$USER`).

If none is available it prints install instructions. Verified paths: databases dropped with `.env` pointing
at a local server; a stale Docker URL with 5432 taken by a local server; `PG_HOST_PORT=5433` with Docker.

For Redis it uses, in order: the `REDIS_URL` already in `.env` if it answers; a Redis already running on
`localhost:$REDIS_HOST_PORT` (default 6379); Docker (`docker compose up -d redis`) if that port is free.
Dev uses **logical DB 1** and tests **DB 2**, so a Redis that already holds other data in DB 0 is safe to
share: the project only ever deletes its own queue keys (prefix `bulk` / `bulk-test`), never `FLUSHDB`.

## Seed

```bash
npm run seed -- --profile=small --reset     # Large: 20,000 + 5 small workspaces (2,000 … 5,000)
npm run seed -- --profile=full --reset      # Large: 500,000 + 5 small workspaces (benchmarks)
npm run seed -- --profile=small --if-empty  # seed only if empty; otherwise exit 0 untouched (used by compose)

# inside compose, e.g. to reset the dev database:
docker compose run --rm --no-deps seed node scripts/dist/seed.js --profile=small --reset
```

The seed is generated inside Postgres (`generate_series`, `setseed(0.42)`), so values are reproducible.
It runs in one transaction: Ctrl-C rolls everything back and exits 130 (SIGTERM: 143). It uses fixed
workspace IDs:

| Workspace | ID | Rows |
|---|---|---|
| Large | `11111111-1111-4111-8111-111111111111` | 20,000 (small) / 500,000 (full) |
| Small 1…5 | `22222222-2222-4222-8222-00000000000{1..5}` | 2,000 · 2,500 · 3,000 · 4,000 · 5,000 |

Stages follow fixed per-mille weights. `stage=qualified, status=open` matches **exactly 10 %** of Large:
50,000 rows on the full profile, which is the benchmark source set. Without `--reset` the seed refuses to
write into a workspace that already has rows.

## Tests

```bash
npm test
```

Jest projects per package, run in band against a real Postgres (`bulk_test`) and a real Redis
(`TEST_REDIS_URL`, DB 2, queue prefix `bulk-test`). `bullmq-recovery` also starts a throwaway `redis-server` of
its own so it can stop and restart it. Each spec file opens with a comment naming the safety mechanism it
proves, and what breaks without it.

| Spec | Proves |
|---|---|
| `api/…/idempotency` | 20 parallel identical submits → one job, all 202; replay header; new job after completion; canonical equivalence; 422 cap leaves nothing; submit inserts no items |
| `worker/…/resume` | real worker process SIGKILLed **mid-transaction** of batch 4 → exactly 3 batches visible → `stalled` → resumed, `verify-job.sql` passes |
| `worker/…/snapshot` | SIGKILL mid-chunk 3 → cursor shows exactly 2 chunks → resumed, no duplicates; cutoff (rows created after submit never move); edit-before-read; truncation at the cap |
| `worker/…/fencing` | a zombie with an old token writes nothing after a re-claim |
| `worker/…/concurrent-edit` | manual moves after the snapshot are skipped (deterministic) and never overwritten under a real race |
| `worker/…/overlap` | two overlapping jobs → each record gets exactly one bulk transition |
| `worker/…/isolation`, `fairness` | one running job per workspace (also under racing claimers); stalled jobs never starved; attempt cap; the claim stamps the workspace as served |
| `api/…/dispatch`, `shared/…/messaging`, `redis` | submit sends one message after commit; a replay dispatches again (no-op while the message exists, re-creates a lost one); Redis down → still 202 (the sweep heals); born-completed jobs are not dispatched; dispatcher dedupe, payload validation, timeout, capped reconnect |
| `worker/…/processor` | every outcome of a delivered message: unknown or terminal → dropped; blocked or live lease → re-checked later; claimed → runs; attempt cap; error → back-off; shutdown → handed back at once; a blocked workspace never blocks others |
| `worker/…/sweep` | a lost dispatch is healed; one sweeper per round (advisory lock); reclaims first, then least-recently-served; non-claimable jobs never dispatched |
| `worker/…/bullmq-recovery` | real worker processes: SIGKILL mid-move and mid-snapshot → redelivered and resumed; SIGTERM → next worker resumes without waiting for the lease; Redis stopped mid-job (0 s and 4 s) → the job completes on attempt 1 and dispatch recovers within 5 s |
| `worker/…/job-runner` | lock_timeout retried with back-off; give-up releases the lease; abort between batches; non-transient errors |
| `api/…/shutdown`, `worker/…/shutdown`, `scripts/…/signals` | 503 + drain + exit 0; current batch commits and the lease is released; scripts roll back and exit 130/143 |
| `api/…/progress`, `bulk-job.health` | progress reflects committed state; phases; all six health states |
| `foundation`, `http`, `isolation` (api), `migrations`, `seed`, `request-hash`, `config` | Part 1, error mapping, 404 across workspaces, schema/indexes, seed exactness, hashing, config validation |

## Benchmarks

The API and worker must be running against the database you benchmark (`DATABASE_URL`).

```bash
npm run seed -- --profile=full --reset
npm run bench:bulk -- --api=http://localhost:3000 --out=bench-results/<ts>
npm run bench:load -- --api=http://localhost:3000 --profile=full --out=bench-results/<ts>   # re-seeds between phases
API_URL=http://localhost:3000 npm run bench:kill -- --local --out=bench-results/<ts>       # or --docker
bash scripts/bench/hardware.sh
psql "$DATABASE_URL" -v job_id=<uuid> -f scripts/verify-job.sql                            # correctness proof for one job
```

`bench:kill --local` starts and kills its own worker, so stop any other worker first. After the kill it
polls until the job shows `stalled` (the lease has expired), then restarts the worker; `--restart=immediate`
restarts it right after the kill instead. It prints a timeline (kill, BullMQ stall, DB lease expiry, resume,
completion), reading the message state with `scripts/bench/queue-watch.ts`. Ctrl-C during `bench:bulk` or
`bench:load` prints the partial results collected so far.

## API

Every request to `/opportunities` and `/bulk-jobs` needs the header `X-Workspace-Id: <uuid>`. A missing or
invalid header returns 400 `INVALID_WORKSPACE_HEADER`; an unknown workspace returns 404
`WORKSPACE_NOT_FOUND`. A resource from another workspace is a **404**, never a 403. Errors look like
`{ "error": { "code", "message" } }`. Money is accepted as a number or a decimal string and returned as a
string (`"1250.00"`). Timestamps are ISO-8601 UTC.

```bash
WS=11111111-1111-4111-8111-111111111111
API=http://localhost:3000
```

| Method | Path | Notes |
|---|---|---|
| `POST` | `/opportunities` | `{ name, value, ownerId, stage?="new_lead", status?="open" }` → 201. Creates no transition. |
| `PATCH` | `/opportunities/:id/stage` | `{ toStage }` → 200. Manual move: always wins, bumps `version`, writes a `manual` transition. Moving to the current stage is a no-op. |
| `GET` | `/opportunities?stage=&limit=50&cursor=` | Keyset pagination (`limit` ≤ 200; `cursor` = last id) → `{ items, nextCursor }` |
| `POST` | `/bulk-jobs` | `{ filter, targetStage }` → **202** for a new job *and* for a replay (`Idempotent-Replayed: true`). 422 `FILTER_TOO_BROAD` above `MAX_BULK_SIZE` (50,000). |
| `GET` | `/bulk-jobs/:id` | Progress plus `phase` and `health` ∈ queued · waiting · running · stalled · completed · failed |
| `GET` | `/healthz` | Liveness: always `200 {"status":"ok"}` while the process runs. No workspace header. |
| `GET` | `/readyz` | Readiness: `200 {"status":"ready"}`; `503 {"status":"shutting_down"}` once shutdown has started. Checks the API process and Postgres only: with Redis down the API still accepts jobs, and the sweep dispatches them later. |

```bash
# list
curl -s "$API/opportunities?stage=qualified&limit=2" -H "X-Workspace-Id: $WS"

# manual move
curl -s -XPATCH "$API/opportunities/<id>/stage" -H "X-Workspace-Id: $WS" \
     -H 'content-type: application/json' -d '{"toStage":"negotiation"}'

# bulk move (filter: stage, ownerId, status, valueMin, valueMax, createdFrom, createdTo — at least one)
curl -s -i -XPOST "$API/bulk-jobs" -H "X-Workspace-Id: $WS" -H 'content-type: application/json' \
     -d '{"filter":{"stage":"qualified","status":"open"},"targetStage":"proposal_sent"}'

# progress
curl -s "$API/bulk-jobs/<jobId>" -H "X-Workspace-Id: $WS"
```

Submit is O(1) in the job size: it inserts the job row and runs a bounded count (`LIMIT cap + 1`), and the
worker captures the matching set afterwards (the **snapshot phase**). The 202 body's `totalCount` is the
count at submit. **After** the transaction commits, the API adds one BullMQ message whose id is the job id.
A replay dispatches again: a no-op while the message exists, and it re-creates a lost message without waiting
for the sweep. If Redis is down or slow (`DISPATCH_TIMEOUT_MS`), the API logs a warning and still
answers 202: the job is in Postgres, and the sweep dispatches it within `SWEEP_INTERVAL_MS`. Example
`GET /bulk-jobs/:id` response while moving:

```json
{ "jobId": "…", "workspaceId": "…", "status": "processing", "phase": "moving", "health": "running",
  "targetStage": "proposal_sent", "filter": { "stage": "qualified", "status": "open" },
  "totalCount": 50000, "matchedAtSubmit": 50000, "snapshottedCount": 50000,
  "movedCount": 29880, "skippedCount": 120, "remainingCount": 20000,
  "attemptCount": 1, "itemsPerSecond": 812.4, "createdAt": "…", "startedAt": "…",
  "lastProgressAt": "…", "leaseExpiresAt": "…", "completedAt": null, "blockedByJobId": null, "error": null }
```

- `phase` is `snapshotting` while the worker captures the set, `moving` after it, `null` when the job is
  queued or finished.
- While snapshotting, `totalCount` is `matchedAtSubmit`, `snapshottedCount` grows, and `remainingCount` is
  `null`. Once the snapshot is done, `totalCount` is the number of captured items and is final.

**Slow, stuck or failed**, from `health` and the committed fields (every step renews the 30 s lease and sets
`lastProgressAt`):

| What the user sees | Meaning |
|---|---|
| **Slow:** `running`, `lastProgressAt` recent, `itemsPerSecond` low | A worker is committing steps; the counts keep growing, just slowly |
| **Stuck:** `stalled` | The lease expired: the worker died (no step within `LEASE_SECONDS`, 30 s), or it handed the job back (shutdown, error retry). Resumes automatically when the message is redelivered; `attemptCount` rises |
| **Stuck:** `queued` for a long time | No free worker slot, or no worker running |
| **Waiting (not stuck):** `waiting` | Another job of this workspace is running; `blockedByJobId` names it |
| **Failed:** `failed`, `error` set | Terminal, after `MAX_ATTEMPTS` (5) claims. Already-moved opportunities stay moved; `movedCount` says how many |

**A half-applied job** has `status: processing`. Some opportunities are already in the target stage and
the rest are in their old stages, and the counts cover committed batches only. Each 500-item batch is
atomic; the 50K operation as a whole is not. After a crash the job shows `stalled` once the lease expires.
BullMQ redelivers its message once the dead worker's queue lock has expired and a live worker's stalled check
sees it, and that worker resumes from the snapshot cursor or the `pending` items.

## Graceful shutdown

- **api** (SIGTERM / SIGINT): `/readyz` turns 503 and every new request gets
  `503 {"error":{"code":"SERVICE_UNAVAILABLE",…}}` with `Retry-After: 5` and `Connection: close` (each one is
  logged at `warn`). The server stops accepting connections, waits for in-flight requests, closes the pool
  and the Redis connection, and exits **0**. After `SHUTDOWN_TIMEOUT_MS` (25 s) it closes the remaining
  connections and exits **1**.
  Once the listener is closed, brand-new TCP connections are refused by the OS: the 503 applies to requests
  on already-open keep-alive connections and to anything that reaches the app during the drain, which is the
  normal case behind a load balancer that has stopped routing on readiness.
- **worker**: stops fetching messages, lets the current batch or snapshot chunk commit, releases its lease and
  hands the message back to the queue with no delay, so another worker resumes at once. Then it stops the
  sweep, closes the Redis connections and the pool, and exits **0**. If the timeout is hit it exits **1**
  without waiting; the lease and the queue lock simply expire and the job is redelivered — still safe.
- **scripts**: `migrate` and `seed` run in a transaction that rolls back on a signal, then exit 130 (SIGINT)
  or 143 (SIGTERM).
- An uncaught exception or unhandled rejection is logged at `fatal`, triggers the same graceful shutdown, and
  exits **1**.

Compose gives `api` and `worker` `stop_grace_period: 30s`, longer than `SHUTDOWN_TIMEOUT_MS`.

## Logging

pino JSON on stdout in every service (`service: api | worker | migrate | seed`). `LOG_LEVEL` sets the level
(default `info`); `LOG_PRETTY=true` switches to human-readable output for local development.

- **api:** pino-http logs one line per request with method, url, status and response time. Each request has an
  id: the incoming `X-Request-Id` header if present (≤ 128 chars), otherwise a new UUID. It is returned as the
  `X-Request-Id` response header, including on errors. 5xx responses are logged with the error; 4xx at `warn`
  without internals. Clients never see stack traces or SQL.
- **worker:** every line carries `jobId`, `workspaceId`, the fencing `token` and the `phase`. Batch and chunk
  lines add counts and durations. Each delivered message logs its outcome (`claimed job`, or at `debug`
  `message delayed` with the reason); the sweep logs `sweep round` with `found` and `dispatched` (at `info`
  when it dispatched something).

## Configuration

| Env var | Default | Used by | Meaning |
|---|---|---|---|
| `DATABASE_URL` | `postgres://postgres:postgres@localhost:5432/bulk` | all | |
| `TEST_DATABASE_URL` | `…/bulk_test` | tests | |
| `REDIS_URL` | `redis://localhost:6379` | api, worker | Redis for BullMQ (`npm run setup` writes `…/1`) |
| `TEST_REDIS_URL` | `redis://localhost:6379/2` | tests | Test Redis; the tests only delete keys under `bulk-test` |
| `BULL_PREFIX` | `bulk` | api, worker | BullMQ key prefix (tests: `bulk-test`) |
| `DISPATCH_TIMEOUT_MS` | `1000` | api, worker | Limit for one dispatch; on timeout the API still answers 202 and the sweep heals |
| `LOG_LEVEL` | `info` | all | pino level (`fatal` … `trace`, `silent`) |
| `LOG_PRETTY` | `false` | api, worker | human-readable logs |
| `PORT` | `3000` | api | |
| `API_DB_POOL_MAX` | `20` | api | API pool size |
| `MAX_BULK_SIZE` | `50000` | api, worker | Cap: submit → 422 above it; the snapshot never grows past it |
| `SNAPSHOT_COUNT_TIMEOUT_MS` | `15000` | api | `statement_timeout` for the submit transaction (insert + bounded count) |
| `SHUTDOWN_TIMEOUT_MS` | `25000` | api, worker | Drain limit before a forced exit 1 |
| `WORKER_CONCURRENCY` | `4` | worker | BullMQ `concurrency`: jobs in flight per worker process (global cap = replicas × this) |
| `WORKER_DB_POOL_MAX` | `WORKER_CONCURRENCY + 1` | worker | Separate, small pool (the sweep leader holds one more connection for its advisory lock) |
| `BULLMQ_LOCK_MS` | `30000` | worker | Queue lock of an active message, renewed every half of it while the processor runs |
| `BULLMQ_STALLED_INTERVAL_MS` | `15000` | worker | How often a worker looks for messages whose lock expired (dead worker) |
| `BULLMQ_MAX_STALLED` | `10` | worker | Redeliveries before BullMQ drops a message; the sweep re-dispatches it (the real cap is `MAX_ATTEMPTS`) |
| `BLOCKED_RETRY_DELAY_MS` | `5000` | worker | Re-check delay for a message whose workspace already runs a job |
| `LEASE_RECHECK_DELAY_MS` | `5000` | worker | Re-check delay for a redelivered message whose DB lease is still live |
| `SWEEP_INTERVAL_MS` | `30000` | worker | Leader sweep period (also runs once at start) |
| `SWEEP_LIMIT` | `500` | worker | Most jobs dispatched per sweep round |
| `SNAPSHOT_CHUNK_SIZE` | `2000` | worker | Opportunities read per snapshot chunk (one transaction each) |
| `BATCH_SIZE` | `500` | worker | Items per move batch transaction |
| `BATCH_PAUSE_MS` | `50` | worker | Sleep between batches and between snapshot chunks (pacing) |
| `LEASE_SECONDS` | `30` | worker | Job lease, renewed by every batch and chunk |
| `MAX_ATTEMPTS` | `5` | worker | Claims allowed before the job → `failed` |
| `BATCH_LOCK_TIMEOUT_MS` | `2000` | worker | `lock_timeout` per batch / chunk |
| `BATCH_STATEMENT_TIMEOUT_MS` | `10000` | worker | `statement_timeout` per batch / chunk; must be < lease (checked at startup) |
| `BATCH_MAX_TRANSIENT_RETRIES` | `10` | worker | Consecutive transient failures before releasing the lease |
| `CRASH_AFTER_BATCHES` | unset | worker | **Test only:** SIGKILL itself before COMMIT of batch N+1 |
| `CRASH_DURING_SNAPSHOT_AFTER_CHUNKS` | unset | worker | **Test only:** SIGKILL itself before COMMIT of snapshot chunk N+1 |
| `REDIS_SERVER_BIN` | `redis-server` | tests | Binary for the throwaway Redis of `bullmq-recovery` |
| `PG_HOST_PORT`, `API_HOST_PORT`, `REDIS_HOST_PORT` | `5432`, `3000`, `6379` | compose, setup | Published host ports (see *Quick start*) |

An invalid value stops the process at startup with a message naming the variable.

## Implemented / not implemented

**Implemented:** workspace guard; create, manual move and list opportunities; bulk submit with server-side
idempotency, O(1) submit and the 50K cap; BullMQ dispatch after commit with Postgres-owned claims and a leader
sweep; worker with a chunked, resumable snapshot phase, lease, fencing, version guard, pacing, retries and crash
recovery; one running job per workspace with fair sweep order; graceful shutdown with
503 draining for api, worker and scripts; health and readiness endpoints; structured logging with request
ids; progress with phase and health; deterministic seed; tests; benchmark scripts; per-package Docker images.

**Not implemented (out of scope by design):** UI · authentication · board/pipeline summaries, per-stage
counts, value rollups · filtering/sorting beyond the documented filter · downstream automation events ·
deployment/CI/Kubernetes · custom fields, contacts, notes, tasks · exhaustive validation/error taxonomy ·
other brokers (SQS/Kafka) · **cancel endpoint** · **client `Idempotency-Key`** · **per-workspace
pipelines** · opportunity deletion · several workers on one job (range splitting).

## Assumptions

1. The stage catalogue is fixed and shared across workspaces (12 constants). Per-workspace pipelines would need a `pipeline_stages` table.
2. "Date range" filters on `created_at`: `createdFrom` inclusive, `createdTo` exclusive. Only **absolute** ISO-8601 date-times with an explicit offset (`Z` or `±hh:mm`) are accepted, so a filter never depends on server time zone or "now".
3. Value range bounds are inclusive.
4. A bulk filter must contain at least one field. `filter.stage` equal to `targetStage` is rejected (a no-op job).
5. A filter matching more than 50,000 opportunities at submit is rejected with 422 and no job is created; the user narrows the filter. A filter matching nothing creates a job that is immediately `completed` with `totalCount: 0`.
6. Opportunities already in the target stage are excluded from the snapshot.
7. A job ends `completed` with `skippedCount ≥ 0`. `failed` is reserved for job-level failure after `MAX_ATTEMPTS`.
8. Manual moves are last-writer-wins for users. Bulk never overwrites a change made after the row was snapshotted.
9. A manual move to the current stage is a no-op (200, no transition, no version bump).
10. Opportunity deletion is out of scope (hence no FK from items to opportunities).
11. No authentication: `X-Workspace-Id` is trusted once the workspace is known to exist.
12. Idempotency without a client key: identical *active* requests dedupe; an identical request after completion creates a new job.
13. A non-UUID `:id` in a path is reported as 404 (it cannot exist), not 400.
14. Each re-claim increments `attempt_count`, including after a graceful release (SIGTERM), so `MAX_ATTEMPTS` counts claims, not crashes.
15. **Snapshot semantics with a cutoff:** a job moves the opportunities that existed at submission (`created_at <= snapshot_cutoff`) and match the filter *when the worker reads their chunk*. Records created after submit are never moved. A record edited out of the filter before its chunk is read is not moved; one edited after is skipped by the version guard. `totalCount` is final only once `phase` becomes `moving`.
16. **Truncated at the cap:** if rows moved *into* the filter between submit and the snapshot and the set would exceed `MAX_BULK_SIZE`, the snapshot stops at the cap. The job still completes, and its `error` field reads `snapshot truncated at cap`.
17. **Fair scheduling:** BullMQ delivers messages roughly in arrival order. A message whose workspace already runs a job does not hold a slot: it is put back with a `BLOCKED_RETRY_DELAY_MS` delay, so a busy workspace never blocks others. The sweep dispatches expired-lease reclaims first, then queued jobs of the workspace served least recently (never-served first), then the oldest. Fairness is per claim, not per row: a workspace's running job keeps its slot until it finishes, and there is no preemption.
18. **At-least-once delivery:** a message can be delivered more than once (redelivery after a stall, a sweep re-dispatch). That is safe because every delivery goes through the same Postgres claim: only one worker can own a job, and a stale owner's writes are fenced.
19. **Redis is not a source of truth.** Redis runs with the append-only file on, but if its data is lost, every queued or stalled job is dispatched again by the sweep from Postgres within `SWEEP_INTERVAL_MS`.
20. **Back-to-back jobs of one workspace:** the next job starts within `BLOCKED_RETRY_DELAY_MS` (5 s) of the previous one finishing; polling found it within 1 s. Configurable; see DESIGN.md §6.

## Environment notes (authoring machine)

- The compose path was verified end to end on Colima. See *Quick start* for the exact command, results
  and versions.
- The non-Docker tests and the benchmarks in BENCHMARKS.md ran against Homebrew **PostgreSQL 14.19** and
  **Redis 7.2.5** on the host. Compose uses **PostgreSQL 16** and **Redis 7 (alpine)**, where the same suite
  passes (232/232).
