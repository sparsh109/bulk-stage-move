# BullMQ dispatch: change plan

Written before any code change, from the code at tag `v2-polling` (`be8d629`). It maps the fixed decisions of the BullMQ spec onto the real files. Nothing in the code contradicts the spec, so work continues phase by phase without a stop.

## 1. Current dispatch flow (as it exists)

Submit (API):

1. `api/src/controllers/bulk-job.controller.ts` → `BulkJobService.submit` (`api/src/services/bulk-job.service.ts`).
2. `BulkJobService.tryCreate`: one transaction. `BulkJobRepository.insertIfAbsent` inserts the job `queued` (dedupe on `uq_active_request`), `OpportunityRepository.countForSnapshot` runs the bounded count, then `completeEmpty` (0 matches, born `completed`) or `setMatchedAtSubmit`. Commit.
3. On a conflict: `findActiveByHash` returns the active identical job (`replayed: true`).
4. Nothing tells a worker. The job row is the only signal.

Dispatch (worker), by polling:

1. `worker/src/bootstrap.ts:main` → `createWorker` → `WorkerLifecycle.start` → `BulkMoveJobRunner.run` (`worker/src/jobs/bulk-move.jobs.ts`).
2. `run` starts `WORKER_CONCURRENCY` slot loops. Each loop calls `JobClaimService.claim` → `BulkJobRepository.claim` (`shared/src/repositories/bulk-job.repository.ts`).
3. `claim` is one CTE: `picked` (queued, or processing with an expired lease; the liveness `NOT EXISTS`; order: reclaims first, then least-recently-served workspace, then age; `FOR UPDATE OF j SKIP LOCKED`), `claimed` (status, lease, `attempt_count + 1` = fencing token, clears the previous attempt's error), `served` (stamps `workspaces.last_bulk_claim_at`). A lost race on `uq_one_running_per_ws` raises 23505, which `JobClaimService.claim` treats as "nothing claimed".
4. `JobClaimService.claim` fails a job whose `attempt_count > MAX_ATTEMPTS`.
5. A claimed job runs `SnapshotService.run` (fenced keyset chunks), then `BulkMoveService.processJob` (fenced batches). Both go through `StepLoop.run`: pacing, transient retries, and on a non-transient error `recordError` + `releaseLease`.
6. When nothing is claimable the slot sleeps `POLL_INTERVAL_MS`.

Shutdown (worker): `WorkerLifecycle.shutdown` aborts the signal. A busy slot finishes its current transaction, `StepLoop` releases the lease (`'stopped'`), the slot exits. Then the pool ends and the process exits 0 (1 after `SHUTDOWN_TIMEOUT_MS`).

## 2. Target flow

- **API:** commit as today, then `BulkJobDispatcher.dispatch(jobId, workspaceId)` with a 1 s timeout. If dispatch fails, log `warn` and still return 202. Replays dispatch too (a no-op when the job is already queued). Born-completed jobs are not dispatched.
- **Worker:** a BullMQ `Worker` (`concurrency = WORKER_CONCURRENCY`) runs `BulkMoveProcessor.process` per message. It claims that one job by id in Postgres (`claimJobById`). Only that claim grants ownership. It then runs the existing snapshot and move phases inside the processor and maps every outcome to a BullMQ action (table in §2.4 of the spec).
- **Sweep:** one leader per round (session advisory lock on a dedicated client) re-dispatches what Postgres says is claimable. It runs once at worker start and then every `SWEEP_INTERVAL_MS`.

## 3. Exact change list

### Create

| File | What |
|---|---|
| `shared/src/messaging/bulk-queue.ts` | `BULK_QUEUE = 'bulk-jobs'`, `BULK_JOB_NAME = 'bulk-move'`, `BulkMovePayload` (`{ v: 1, bulkJobId, workspaceId }`) with `parseBulkMovePayload` (hand-written guard; shared has no zod), `redisConnection(url, role)` (worker role: `maxRetriesPerRequest: null`; producer role: `enableOfflineQueue: false` so dispatch fails fast when Redis is down), `createBulkQueue`, and `BulkJobDispatcher` (`dispatch` → `'created' \| 'exists'`, with a timeout). |
| `shared/src/messaging/index.ts` | Barrel; exported as `@bulk/shared/messaging` (package `exports`, jest `moduleNameMapper`, tsconfig paths). |
| `shared/test/fixtures/redis.ts` | Test Redis: `TEST_REDIS_URL` (default `redis://localhost:6379/2`), prefix `bulk-test`, a shared test queue, `resetQueue()` (obliterate, never `FLUSHDB`), `closeTestQueue()`. |
| `shared/test/messaging.spec.ts` | Phase 1 round trip; phase 2 dispatcher idempotency, payload validation, timeout. |
| `api/test/integration/dispatch.spec.ts` | Phase 3: one queue job per submit, replay keeps one, Redis down still 202 with the row present, empty job not dispatched, dispatch only after commit. |
| `worker/src/jobs/bulk-move.processor.ts` | `BulkMoveProcessor`: the outcome table of spec §2.4, one branch per row, each commented. |
| `worker/src/jobs/bulk-queue.consumer.ts` | `BulkQueueConsumer.run(signal)`: creates the BullMQ `Worker`, starts the sweep, waits for abort, then `worker.close()`, stops the sweep, closes Redis connections. It keeps the `{ run(signal) }` shape `WorkerLifecycle` already drives, so the lifecycle and its unit tests stay as they are. |
| `worker/src/services/sweep.service.ts` | `SweepService.round()`: `pg_try_advisory_lock` on a dedicated `pg.Client` held while this process is leader; `findClaimable(SWEEP_LIMIT)`; dispatch each; log `{ found, dispatched }`. |
| `worker/test/integration/processor.spec.ts` | Phase 4: every processor branch through a real queue and a real BullMQ `Worker`. |
| `worker/test/integration/sweep.spec.ts` | Phase 5: lost dispatch healed, one sweeper per round, least-recently-served order. |
| `worker/test/integration/bullmq-recovery.spec.ts` | Phase 6: SIGKILL mid-move and mid-snapshot, SIGTERM hand-off without waiting for the lease, Redis restart mid-job. |
| `worker/test/helpers/redis-server.ts` | Starts a throwaway `redis-server` on a free port for the restart test. The user's Redis is never restarted. |

### Modify

| File | Change |
|---|---|
| `shared/src/repositories/bulk-job.repository.ts` | **Add** `claimById(db, id, leaseSeconds)`: the same predicate, token increment, error reset and `served` stamp as `claim`, plus `j.id = $1`; still throws 23505 on a lost race. **Add** `dispatchState(db, id)`: status, `lease_live`, `blocked_by` (for the processor to classify a failed claim). **Add** `findClaimable(db, limit)`: the claim predicate without locking, ordered reclaims first, then least-recently-served, then `created_at`. **Remove** `claim` in phase 7 (no production caller is left; the sweep uses `findClaimable`). |
| `shared/package.json` | Dependencies `bullmq`, `ioredis`; export `./messaging`. |
| `worker/src/services/job-claim.service.ts` | `claim()` → `claimById(id)` returning a union: `claimed \| not_found \| terminal \| blocked \| lease_live \| attempts_exceeded`. 23505 maps to `blocked`. Attempt cap kept. |
| `worker/src/bootstrap.ts` | `createWorker` returns `claims, snapshot, moves, processor` (and a `consumer` when given Redis). `main` wires the consumer instead of `BulkMoveJobRunner`. |
| `worker/src/lifecycle.ts` | Doc comment only (steps now name `worker.close()`); the code already waits on `runner.run`. |
| `worker/src/config/env.ts` | Add `REDIS_URL`, `BULL_PREFIX`, `BULLMQ_LOCK_MS`, `BULLMQ_STALLED_INTERVAL_MS`, `BULLMQ_MAX_STALLED`, `BLOCKED_RETRY_DELAY_MS`, `LEASE_RECHECK_DELAY_MS`, `SWEEP_INTERVAL_MS`, `SWEEP_LIMIT`, `DISPATCH_TIMEOUT_MS`. Remove `POLL_INTERVAL_MS` (phase 7). |
| `api/src/services/bulk-job.service.ts` | Inject a `JobDispatcher`. After commit (created, not born-completed) and on replay: `dispatch`, catch, `warn`. |
| `api/src/bootstrap.ts` | Build the queue and dispatcher from config; `createApi` accepts an optional `dispatcher` and `closeQueue`. |
| `api/src/lifecycle.ts` | Close the queue connection after the HTTP drain, before `pool.end` (new optional dep `closeQueue`). |
| `api/src/config/env.ts` | Add `REDIS_URL`, `BULL_PREFIX`, `DISPATCH_TIMEOUT_MS`. |
| `api/test/helpers/app.ts` | Default dispatcher = the test queue, so worker tests that submit through the API also dispatch. |
| `shared/test/fixtures/env.ts` | Point `REDIS_URL` / `BULL_PREFIX` at the test Redis DB and prefix before any config loads (same as `DATABASE_URL`). |
| `shared/test/fixtures/db.ts` | `resetDb` also resets the test queue; `closeTestPool` also closes it. |
| `shared/test/fixtures/job-driver.ts` | `claimNext` = `findClaimable(1)` + `claimById` (same oldest-claimable semantics for api tests). |
| `worker/test/helpers/worker.ts`, `worker-process.ts` | Drop `POLL_INTERVAL_MS`; spawned workers get short BullMQ/sweep timings. |
| Worker integration tests | `claims.claim()` → `claims.claimById(jobId)` (each test already knows its job id). |
| `scripts/bench/bulk-run.ts`, `kill-resume.sh` | Pickup latency (submit → first batch); kill timeline (kill → BullMQ stall → lease expiry → resume). |
| `docker-compose.yml` | `redis:7-alpine` with AOF and `redis-cli ping` healthcheck, `${REDIS_HOST_PORT:-6379}`; api/worker/test get `REDIS_URL` and depend on Redis healthy. |
| `Dockerfile.test` | `apk add redis`, only so the Redis-restart test has a `redis-server` binary. |
| `scripts/setup-local.sh` | Resolve Redis: an existing local server answering PING (logical DB 1 for dev, 2 for tests), else Docker if the port is free, else explain; write `REDIS_URL` / `TEST_REDIS_URL`. |
| `.env.example`, `README.md`, `DESIGN.md`, `BENCHMARKS.md`, `docs/test-parity.md` | Phases 7, 9 and 10. |

### Delete

| File | Why |
|---|---|
| `worker/src/jobs/bulk-move.jobs.ts` | The polling slot loops; replaced by the BullMQ `Worker` + `BulkMoveProcessor` (phase 4; any leftover in phase 7). |

## 4. Test impact

Keep = unchanged. Adapt = same name and same property proven, new calling code. Replace = a new test proves the property under BullMQ; listed in `docs/test-parity.md`.

| Test | Decision | How / why |
|---|---|---|
| `worker/unit/lifecycle` (3 tests) | Keep | The consumer keeps the `run(signal)` contract. |
| `worker/unit/config` "applies documented defaults" | Adapt | Drop `POLL_INTERVAL_MS`, assert the new defaults. |
| other `worker/unit/config` tests | Keep | |
| `worker/isolation` "one running job per workspace; other workspaces proceed" | Adapt | `claimById(a1)`, `claimById(b1)` succeed; `claimById(a2)` is `blocked`; after a1 completes a2 claims. |
| `worker/isolation` "concurrent claimers racing on the same workspace → exactly one processing" | Adapt | 5 concurrent `claimById` on 5 queued jobs of one workspace → exactly one `claimed`; the 23505 path now returns `blocked`. |
| `worker/isolation` "a live lease is never stolen; …" | Adapt | `claimById` twice → second is `lease_live`; after expiry token 2. |
| `worker/isolation` "a stalled job is resumed even when an older queued job …" | Adapt | `claimById(stalled)` → token 2; `claimById(older)` → `blocked`. The liveness predicate is the same SQL. |
| `worker/isolation` "more than MAX_ATTEMPTS claims → job failed …" | Adapt | Same loop via `claimById`; then `attempts_exceeded`, then `terminal`. |
| `worker/isolation` "releaseLease / failJob are fenced by the token" | Adapt | Re-claim via `claimById`. |
| `worker/fairness` "A queues 3 jobs, B queues 1 later; one slot claims A1, B1, A2, A3" | Replace | Spec §2.7: BullMQ is roughly FIFO, so claim order is no longer chosen by a query. Replaced by "sweep dispatches least-recently-served workspace first" and "a blocked workspace job does not block jobs of other workspaces" (`sweep.spec`, `processor.spec`). |
| `worker/fairness` "the claim stamps the workspace as served in the same statement" | Adapt | `claimById` keeps the `served` CTE (the sweep's order needs it). |
| `worker/fairness` "an expired-lease reclaim is chosen before any queued job …" | Replace | Becomes "the sweep lists expired-lease reclaims before any queued job" (`sweep.spec`). |
| `worker/resume` "SIGKILL inside batch 4 …" | Adapt | The spawned worker gets the job from the queue (submit dispatches); the new owner uses `claimById`. Assertions unchanged. |
| `worker/resume` "SIGTERM: worker finishes its current batch …" | Keep | Spawned worker; still asserts exit 0, whole batches, lease released. |
| `worker/resume` "a real worker process picks up a submitted job and completes it" | Keep | Now proves queue delivery end to end. |
| `worker/shutdown` "SIGTERM mid-batch …" | Adapt | Job inserted directly → the startup sweep dispatches it; new owner via `claimById`. |
| `worker/snapshot` (5 tests) | Adapt | `claims.claim()` → `claimById(jobId)`; the crash test's spawned worker is fed by the sweep or the API. |
| `worker/concurrent-edit` (2), `overlap` (1), `fencing` (3), `job-runner` (5) | Adapt | Only the claim call changes. |
| `api/progress` (5), `api/idempotency` (12 + validation) | Keep | `claimNext` keeps its meaning (oldest claimable); dispatch to the test queue is invisible to them. |
| `api/unit/lifecycle` (7) | Keep | `closeQueue` is optional; a new test covers it. |
| `shared/repositories` "fence renews the lease only for the current token" | Adapt | Its setup claim uses `claimById`. |
| Everything else (scripts, shared domain/db, http, foundation) | Keep | Untouched by dispatch. |

New tests (spec §2.3–§2.6): dispatcher idempotency, payload validation, timeout; submit dispatches one message, replay leaves one, Redis down → 202, born-completed not dispatched; processor branches (not found, terminal, blocked → delayed, live lease → delayed, success, attempt cap, error → delayed backoff, shutdown → re-queued at once); sweep heals a lost dispatch, one sweeper per round, order; SIGKILL mid-move and mid-snapshot through the queue; SIGTERM hand-off without waiting for the lease; Redis restart mid-job; `ApiLifecycle` closes the queue after the drain.

## 5. Config changes

| Variable | Default | Where | Status |
|---|---|---|---|
| `REDIS_URL` | `redis://localhost:6379` | api, worker | added |
| `BULL_PREFIX` | `bulk` | api, worker | added |
| `DISPATCH_TIMEOUT_MS` | `1000` | api, worker (sweep) | added |
| `BULLMQ_LOCK_MS` | `30000` | worker | added |
| `BULLMQ_STALLED_INTERVAL_MS` | `15000` | worker | added |
| `BULLMQ_MAX_STALLED` | `10` | worker | added |
| `BLOCKED_RETRY_DELAY_MS` | `5000` | worker | added |
| `LEASE_RECHECK_DELAY_MS` | `5000` | worker | added |
| `SWEEP_INTERVAL_MS` | `30000` | worker | added |
| `SWEEP_LIMIT` | `500` | worker | added |
| `TEST_REDIS_URL` | `redis://localhost:6379/2` | tests | added |
| `POLL_INTERVAL_MS` | — | worker | removed |
| `REDIS_HOST_PORT` | `6379` | compose | added |

## 6. Risks and open questions

1. **Your local Redis holds other data.** A Redis 7.2 server you already run is on 6379, and its DB 0 holds keys from other apps. The project will use logical DB 1 (dev) and DB 2 (tests) with their own key prefixes, will only ever `obliterate` its own queue, and never runs `FLUSHDB`/`FLUSHALL`, never restarts that server, and never changes its config (its `appendonly` stays `no`; the compose Redis has AOF on).
2. **The Redis-restart test needs its own server.** Restarting the shared Redis is not acceptable, so the test starts a throwaway `redis-server` (homebrew binary locally, `apk add redis` in `Dockerfile.test`). If the binary is missing the test fails with a clear message; it is never skipped.
3. **Back-to-back jobs of one workspace pick up slower.** A blocked job re-checks every `BLOCKED_RETRY_DELAY_MS` (5 s), where polling found it within `POLL_INTERVAL_MS` (1 s). It is configurable. Promoting the next delayed job on completion would remove the wait; it is left out to keep the change to the spec, and noted in DESIGN.md.
4. **Crash recovery takes longer than one lease.** The dead worker's BullMQ lock must expire and be seen by a stalled check (≤ `BULLMQ_LOCK_MS` + `BULLMQ_STALLED_INTERVAL_MS` ≈ 45 s with defaults) before the message is redelivered; the DB lease (30 s) has usually expired by then, so resume ≈ 30–50 s (polling: ≈ 31 s). The benchmark records the real timeline.
5. **Redelivery while the owner is alive** (missed lock renewal, e.g. a Redis blip). The second processor sees a live lease and re-checks later; the first owner finishes and its own completion call to BullMQ fails ("missing lock"). Postgres stays correct; it shows up as one BullMQ error log line.
6. **Dispatch and commit are not atomic.** The API can commit and then fail to dispatch; the sweep heals that within `SWEEP_INTERVAL_MS`, and right away at the next worker start. Redis data loss (no AOF) is healed the same way.
7. **One more database connection per worker process.** The sweep leader keeps a dedicated `pg.Client` for its advisory lock (outside the pool, so slots never wait on it).
8. **`/readyz` stays database-only.** Submissions work while Redis is down (the sweep catches up), so Redis being down should not take the API out of a load balancer.
9. **Advisory-lock key.** The sweep uses its own constant, distinct from the migrator's `727272`.
10. **BullMQ 6.9** (current release) is newer than most examples online. Each API used here (`moveToDelayed(ts, token)` + `DelayedError`, `obliterate({ force })`, `Worker` options, processor `(job, token, signal)`) was checked against its type definitions, and each is exercised by a test.
