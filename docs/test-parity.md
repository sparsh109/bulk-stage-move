# Test parity: v2 (polling) → v3 (BullMQ dispatch)

Every test of the v2 suite, mapped to the v3 suite. The v2 list was saved from tag `v2-polling` before the change (`npm test -- --verbose`, `/tmp/baseline-tests.txt`) and compared with a `--verbose` run of this branch.

- v2 baseline: **183** tests, all passing.
- v3: **232** tests, all passing: **149** kept as they were, **32** adapted (same name, same property, new calling code), **2** intentionally replaced, plus **49** new tests.
- Deleted without a replacement: **none**.

Why tests changed:

- Workers no longer claim "the next job": each BullMQ message names one job, and the worker claims that job by id (`JobClaimService.claimById`, same SQL predicate, token and attempt cap). Tests that used the generic claim as "a new owner" claim the job by id.
- Spawned worker processes receive jobs through the queue: from the API's post-commit dispatch, an explicit dispatch in the test, or the start-up sweep.
- The API test fixture `claimNext` keeps its meaning (the first claimable job, in sweep order) and is built from `findClaimable` + `claimById`.
- Every test resets the test queue with the database (`resetDb`), on its own Redis logical DB and key prefix.

## Baseline → v3

| v2 file | v2 test | Status | v3 test | Notes |
|---|---|---|---|---|
| `api/test/integration/foundation.spec.ts` | missing header → 400 INVALID_WORKSPACE_HEADER | Kept | same |  |
| `api/test/integration/foundation.spec.ts` | non-uuid header → 400 INVALID_WORKSPACE_HEADER | Kept | same |  |
| `api/test/integration/foundation.spec.ts` | unknown workspace → 404 WORKSPACE_NOT_FOUND | Kept | same |  |
| `api/test/integration/foundation.spec.ts` | known workspace → handler receives the id (lowercased) | Kept | same |  |
| `api/test/integration/foundation.spec.ts` | creates with defaults and returns money as a string | Kept | same |  |
| `api/test/integration/foundation.spec.ts` | accepts decimal strings and explicit stage/status | Kept | same |  |
| `api/test/integration/foundation.spec.ts` | rejects invalid body {"name":"x","value":-1,"ownerId":"00000000-0000-4000-8000-00000000000a"} with 400 VALIDATION_ERROR | Kept | same |  |
| `api/test/integration/foundation.spec.ts` | rejects invalid body {"name":"x","value":"1.234","ownerId":"00000000-0000-4000-8000-00000000000a"} with 400 VALIDATION_ERROR | Kept | same |  |
| `api/test/integration/foundation.spec.ts` | rejects invalid body {"name":"x","value":"10","ownerId":"00000000-0000-4000-8000-00000000000a","stage":"bogus"} with 400 VALIDATION_ERROR | Kept | same |  |
| `api/test/integration/foundation.spec.ts` | rejects invalid body {"name":"x","value":"10","ownerId":"not-a-uuid"} with 400 VALIDATION_ERROR | Kept | same |  |
| `api/test/integration/foundation.spec.ts` | rejects invalid body {"name":"x","value":"10","ownerId":"00000000-0000-4000-8000-00000000000a","extra":1} with 400 VALIDATION_ERROR | Kept | same |  |
| `api/test/integration/foundation.spec.ts` | rejects invalid body {"value":"10","ownerId":"00000000-0000-4000-8000-00000000000a"} with 400 VALIDATION_ERROR | Kept | same |  |
| `api/test/integration/foundation.spec.ts` | moves, bumps version and writes one manual transition | Kept | same |  |
| `api/test/integration/foundation.spec.ts` | same stage is a no-op: 200, no transition, no version bump | Kept | same |  |
| `api/test/integration/foundation.spec.ts` | invalid target stage → 400 | Kept | same |  |
| `api/test/integration/foundation.spec.ts` | unknown id, non-uuid id, or another workspace's opportunity → 404 and nothing changes | Kept | same |  |
| `api/test/integration/foundation.spec.ts` | lists one stage with keyset pagination, scoped to the workspace | Kept | same |  |
| `api/test/integration/foundation.spec.ts` | defaults limit to 50 and validates stage / limit | Kept | same |  |
| `api/test/integration/http.spec.ts` | GET /healthz → 200 ok without a workspace header | Kept | same |  |
| `api/test/integration/http.spec.ts` | GET /readyz → 200 ready without a workspace header | Kept | same |  |
| `api/test/integration/http.spec.ts` | echoes a client-supplied id of at most 128 chars | Kept | same |  |
| `api/test/integration/http.spec.ts` | generates a UUID when absent or longer than 128 chars, also on errors | Kept | same |  |
| `api/test/integration/http.spec.ts` | unknown route → 404 ROUTE_NOT_FOUND | Kept | same |  |
| `api/test/integration/http.spec.ts` | malformed JSON → 400 INVALID_JSON | Kept | same |  |
| `api/test/integration/http.spec.ts` | body over 100kb → 413 PAYLOAD_TOO_LARGE | Kept | same |  |
| `api/test/integration/http.spec.ts` | validation errors summarise the zod issues as `path: message` and include details | Kept | same |  |
| `api/test/integration/http.spec.ts` | unexpected error → 500 INTERNAL_ERROR with a generic message (no SQL, no stack) | Adapted | same | passes a no-op dispatcher to `createApi` (now a required dependency) |
| `api/test/integration/idempotency.spec.ts` | submit is O(1) in the job size: 202 with the count seen at submit, and no items inserted | Kept | same |  |
| `api/test/integration/idempotency.spec.ts` | creates a queued job with Location header; the snapshot phase captures exactly the matching rows | Kept | same |  |
| `api/test/integration/idempotency.spec.ts` | applies owner, value-range (inclusive) and created-range (from inclusive, to exclusive) predicates | Kept | same |  |
| `api/test/integration/idempotency.spec.ts` | excludes opportunities already in the target stage | Kept | same |  |
| `api/test/integration/idempotency.spec.ts` | empty snapshot → job created directly as completed with totalCount 0 | Kept | same |  |
| `api/test/integration/idempotency.spec.ts` | 20 parallel identical submits → all 202, one job, one snapshot | Kept | same |  |
| `api/test/integration/idempotency.spec.ts` | retry while queued, then while processing → same job, replayed, Idempotent-Replayed header | Kept | same |  |
| `api/test/integration/idempotency.spec.ts` | same request after the job completed → a NEW job over only the rows matching now | Kept | same |  |
| `api/test/integration/idempotency.spec.ts` | same filter written differently (number vs decimal string, key order) → same job | Kept | same |  |
| `api/test/integration/idempotency.spec.ts` | filter matching more than MAX_BULK_SIZE → 422 FILTER_TOO_BROAD and no job row | Kept | same |  |
| `api/test/integration/idempotency.spec.ts` | exactly MAX_BULK_SIZE matches is accepted | Kept | same |  |
| `api/test/integration/idempotency.spec.ts` | empty filter → 400 VALIDATION_ERROR, nothing created | Kept | same |  |
| `api/test/integration/idempotency.spec.ts` | missing filter → 400 VALIDATION_ERROR, nothing created | Kept | same |  |
| `api/test/integration/idempotency.spec.ts` | invalid target → 400 VALIDATION_ERROR, nothing created | Kept | same |  |
| `api/test/integration/idempotency.spec.ts` | stage === target → 400 VALIDATION_ERROR, nothing created | Kept | same |  |
| `api/test/integration/idempotency.spec.ts` | invalid filter stage → 400 VALIDATION_ERROR, nothing created | Kept | same |  |
| `api/test/integration/idempotency.spec.ts` | invalid status → 400 VALIDATION_ERROR, nothing created | Kept | same |  |
| `api/test/integration/idempotency.spec.ts` | invalid owner → 400 VALIDATION_ERROR, nothing created | Kept | same |  |
| `api/test/integration/idempotency.spec.ts` | valueMin > valueMax → 400 VALIDATION_ERROR, nothing created | Kept | same |  |
| `api/test/integration/idempotency.spec.ts` | bad money → 400 VALIDATION_ERROR, nothing created | Kept | same |  |
| `api/test/integration/idempotency.spec.ts` | createdFrom >= createdTo → 400 VALIDATION_ERROR, nothing created | Kept | same |  |
| `api/test/integration/idempotency.spec.ts` | relative / no-offset date → 400 VALIDATION_ERROR, nothing created | Kept | same |  |
| `api/test/integration/idempotency.spec.ts` | not a date → 400 VALIDATION_ERROR, nothing created | Kept | same |  |
| `api/test/integration/idempotency.spec.ts` | unknown filter field → 400 VALIDATION_ERROR, nothing created | Kept | same |  |
| `api/test/integration/idempotency.spec.ts` | unknown top-level field → 400 VALIDATION_ERROR, nothing created | Kept | same |  |
| `api/test/integration/isolation.spec.ts` | another workspace's opportunity is 404 and list never leaks rows | Kept | same |  |
| `api/test/integration/progress.spec.ts` | queued → snapshotting → moving with committed counts → completed | Kept | same |  |
| `api/test/integration/progress.spec.ts` | waiting: queued behind another running job of the same workspace (blockedByJobId) | Kept | same |  |
| `api/test/integration/progress.spec.ts` | stalled: processing with an expired lease (worker died) | Kept | same |  |
| `api/test/integration/progress.spec.ts` | failed: shows the error | Kept | same |  |
| `api/test/integration/progress.spec.ts` | another workspace's job, an unknown id, or a non-uuid → 404 BULK_JOB_NOT_FOUND | Kept | same |  |
| `api/test/integration/shutdown.spec.ts` | drains in-flight requests, answers 503 meanwhile, then ends the pool and exits 0 | Adapted | same | passes a no-op dispatcher to `createApi` |
| `api/test/unit/bulk-job.health.spec.ts` | completed ← {"status":"completed","lockedUntil":null} blockedBy=null | Kept | same |  |
| `api/test/unit/bulk-job.health.spec.ts` | failed ← {"status":"failed","lockedUntil":null} blockedBy=null | Kept | same |  |
| `api/test/unit/bulk-job.health.spec.ts` | waiting ← {"status":"queued","lockedUntil":null} blockedBy=some-job | Kept | same |  |
| `api/test/unit/bulk-job.health.spec.ts` | queued ← {"status":"queued","lockedUntil":null} blockedBy=null | Kept | same |  |
| `api/test/unit/bulk-job.health.spec.ts` | running ← {"status":"processing","lockedUntil":"2026-01-01T00:00:20.000Z"} blockedBy=null | Kept | same |  |
| `api/test/unit/bulk-job.health.spec.ts` | running ← {"status":"processing","lockedUntil":"2026-01-01T00:00:10.000Z"} blockedBy=null | Kept | same |  |
| `api/test/unit/bulk-job.health.spec.ts` | stalled ← {"status":"processing","lockedUntil":"2026-01-01T00:00:05.000Z"} blockedBy=null | Kept | same |  |
| `api/test/unit/bulk-job.health.spec.ts` | stalled ← {"status":"processing","lockedUntil":null} blockedBy=null | Kept | same |  |
| `api/test/unit/bulk-job.health.spec.ts` | is null before start or with no elapsed time, else rounded to 0.1 | Kept | same |  |
| `api/test/unit/bulk-job.health.spec.ts` | phase is snapshotting/moving only while processing | Kept | same |  |
| `api/test/unit/bulk-job.health.spec.ts` | size is the count seen at submit until the snapshot is done, then the snapshot total | Kept | same |  |
| `api/test/unit/config.spec.ts` | applies documented defaults | Adapted | same | asserts the new `REDIS_URL`, `BULL_PREFIX`, `DISPATCH_TIMEOUT_MS` defaults |
| `api/test/unit/config.spec.ts` | parses integers strictly | Kept | same |  |
| `api/test/unit/lifecycle.spec.ts` | clean drain: close → closeIdle, pool ended, exit 0 | Kept | same |  |
| `api/test/unit/lifecycle.spec.ts` | waits for in-flight requests, then exits 0 | Kept | same |  |
| `api/test/unit/lifecycle.spec.ts` | timeout: a drain that never finishes → closeAllConnections and exit code 1 | Kept | same |  |
| `api/test/unit/lifecycle.spec.ts` | is idempotent: a repeated signal reuses the same shutdown | Kept | same |  |
| `api/test/unit/lifecycle.spec.ts` | fatal trigger → exit 1 even when the drain is clean | Kept | same |  |
| `api/test/unit/lifecycle.spec.ts` | shutdown middleware: once shutting down, new requests get 503 SERVICE_UNAVAILABLE with Retry-After and Connection: close | Kept | same |  |
| `api/test/unit/lifecycle.spec.ts` | shutdown middleware: every 503 it sends is logged (the gate runs before the request logger) | Kept | same |  |
| `api/test/unit/request-hash.spec.ts` | normalises money to 2-decimal strings without floating point | Kept | same |  |
| `api/test/unit/request-hash.spec.ts` | normalises dates to UTC ISO with milliseconds and lowercases ownerId | Kept | same |  |
| `api/test/unit/request-hash.spec.ts` | emits keys in fixed order and omits absent ones | Kept | same |  |
| `api/test/unit/request-hash.spec.ts` | {valueMin: 100} and {valueMin: "100.00"} hash equal | Kept | same |  |
| `api/test/unit/request-hash.spec.ts` | request key order does not matter | Kept | same |  |
| `api/test/unit/request-hash.spec.ts` | equivalent instants in different offsets hash equal | Kept | same |  |
| `api/test/unit/request-hash.spec.ts` | workspace id case does not matter | Kept | same |  |
| `api/test/unit/request-hash.spec.ts` | different targetStage, workspace or filter → different hash | Kept | same |  |
| `scripts/test/migrations.spec.ts` | creates all tables | Kept | same |  |
| `scripts/test/migrations.spec.ts` | creates every named index, with the partial predicates | Kept | same |  |
| `scripts/test/migrations.spec.ts` | is idempotent: migrating again applies nothing | Kept | same |  |
| `scripts/test/seed.spec.ts` | large workspace: 20,000 rows with exact per-stage proportions | Kept | same |  |
| `scripts/test/seed.spec.ts` | 5 small workspaces with the documented sizes | Kept | same |  |
| `scripts/test/seed.spec.ts` | status is consistent with stage; benchmark source set is exact | Kept | same |  |
| `scripts/test/seed.spec.ts` | 40 fixed owners, values and dates in the documented ranges | Kept | same |  |
| `scripts/test/seed.spec.ts` | refuses to seed over existing rows without --reset | Kept | same |  |
| `scripts/test/seed.spec.ts` | --if-empty skips an already-seeded database without touching data (safe on container restart) | Kept | same |  |
| `scripts/test/seed.spec.ts` | --if-empty seeds an empty database | Kept | same |  |
| `scripts/test/seed.spec.ts` | --reset is idempotent and values are reproducible (setseed) | Kept | same |  |
| `scripts/test/seed.spec.ts` | large workspace: 500,000 rows, exactly 50,000 qualified/open | Kept | same |  |
| `scripts/test/seed.spec.ts` | parses profile and flags, rejects contradictions | Kept | same |  |
| `scripts/test/signals.spec.ts` | seed: SIGTERM mid-run → rollback, nothing changed, exit 143 with a log line | Kept | same |  |
| `scripts/test/smoke.spec.ts` | scripts: reaches the test database | Kept | same |  |
| `shared/test/db.spec.ts` | commits on success and rolls back on throw | Kept | same |  |
| `shared/test/db.spec.ts` | applies lock_timeout and statement_timeout for the transaction only | Kept | same |  |
| `shared/test/db.spec.ts` | statement_timeout actually cancels (57014) | Kept | same |  |
| `shared/test/db.spec.ts` | rejects timeout 0 before touching the DB | Kept | same |  |
| `shared/test/db.spec.ts` | rejects timeout -1 before touching the DB | Kept | same |  |
| `shared/test/db.spec.ts` | rejects timeout 1.5 before touching the DB | Kept | same |  |
| `shared/test/db.spec.ts` | rejects timeout NaN before touching the DB | Kept | same |  |
| `shared/test/db.spec.ts` | numeric → string, bigint → number | Kept | same |  |
| `shared/test/db.spec.ts` | emits numbered parameters only, in canonical order | Kept | same |  |
| `shared/test/db.spec.ts` | empty filter → no predicates | Kept | same |  |
| `shared/test/domains.spec.ts` | has 12 ordered stages and validates membership | Kept | same |  |
| `shared/test/domains.spec.ts` | 100 → 100.00 | Kept | same |  |
| `shared/test/domains.spec.ts` | "100.5" → 100.50 | Kept | same |  |
| `shared/test/domains.spec.ts` | "0007.1" → 7.10 | Kept | same |  |
| `shared/test/domains.spec.ts` | 0.1 → 0.10 | Kept | same |  |
| `shared/test/domains.spec.ts` | " 12 " → 12.00 | Kept | same |  |
| `shared/test/domains.spec.ts` | rejects -1 | Kept | same |  |
| `shared/test/domains.spec.ts` | rejects "1.234" | Kept | same |  |
| `shared/test/domains.spec.ts` | rejects 1e+21 | Kept | same |  |
| `shared/test/domains.spec.ts` | rejects null | Kept | same |  |
| `shared/test/domains.spec.ts` | rejects "abc" | Kept | same |  |
| `shared/test/domains.spec.ts` | rejects null | Kept | same |  |
| `shared/test/domains.spec.ts` | rejects {} | Kept | same |  |
| `shared/test/domains.spec.ts` | moneyToCents compares exactly | Kept | same |  |
| `shared/test/pg-errors.spec.ts` | 55P03 is transient | Kept | same |  |
| `shared/test/pg-errors.spec.ts` | 57014 is transient | Kept | same |  |
| `shared/test/pg-errors.spec.ts` | 40P01 is transient | Kept | same |  |
| `shared/test/pg-errors.spec.ts` | 40001 is transient | Kept | same |  |
| `shared/test/pg-errors.spec.ts` | 57P01 is transient | Kept | same |  |
| `shared/test/pg-errors.spec.ts` | 08006 is transient | Kept | same |  |
| `shared/test/pg-errors.spec.ts` | 08003 is transient | Kept | same |  |
| `shared/test/pg-errors.spec.ts` | connection-level node errors are transient | Kept | same |  |
| `shared/test/pg-errors.spec.ts` | 23505 is not transient | Kept | same |  |
| `shared/test/pg-errors.spec.ts` | 23514 is not transient | Kept | same |  |
| `shared/test/pg-errors.spec.ts` | 22P02 is not transient | Kept | same |  |
| `shared/test/pg-errors.spec.ts` | undefined is not transient | Kept | same |  |
| `shared/test/repositories.spec.ts` | insertIfAbsent dedupes active requests by hash | Kept | same |  |
| `shared/test/repositories.spec.ts` | fence renews the lease only for the current token | Adapted | same | its setup claim uses `claimById` |
| `shared/test/repositories.spec.ts` | guardedBulkMove moves only unchanged versions and writes their transitions | Kept | same |  |
| `shared/test/smoke.spec.ts` | shared: reaches the test database | Kept | same |  |
| `shared/test/utils.spec.ts` | carries status, code and exposure | Kept | same |  |
| `shared/test/utils.spec.ts` | waits | Kept | same |  |
| `shared/test/utils.spec.ts` | ends immediately on abort | Kept | same |  |
| `shared/test/utils.spec.ts` | returns at once if already aborted | Kept | same |  |
| `worker/test/integration/concurrent-edit.spec.ts` | opportunities moved manually after the snapshot are skipped, keep the manual stage | Adapted | same | claims the job by id (`claimById`) instead of the generic next-job claim; assertions unchanged |
| `worker/test/integration/concurrent-edit.spec.ts` | manual moves fired while the job runs always win; bulk never lands after a manual move | Adapted | same | claims the job by id (`claimById`) instead of the generic next-job claim; assertions unchanged |
| `worker/test/integration/fairness.spec.ts` | A queues 3 jobs, B queues 1 later; one slot claims A1, B1, A2, A3 (B is not starved behind A) | Replaced | the sweep dispatches the least-recently-served workspace first (B is not starved behind A) | BullMQ delivers roughly FIFO, so claim order is no longer chosen by a query (spec §2.7). Least-recently-served order now applies to what the sweep dispatches; "a blocked workspace job does not block jobs of other workspaces (one slot)" in `processor.spec.ts` covers the starvation side. |
| `worker/test/integration/fairness.spec.ts` | the claim stamps the workspace as served in the same statement | Adapted | same | via `claimById` (keeps the served stamp the sweep order relies on) |
| `worker/test/integration/fairness.spec.ts` | an expired-lease reclaim is chosen before any queued job, even of a never-served workspace | Replaced | the sweep lists expired-lease reclaims before any queued job, even of a never-served workspace | Same reason: the reclaims-first order now governs the sweep's dispatch order. Redelivery of a crashed job is BullMQ's stalled check (`bullmq-recovery.spec.ts`). |
| `worker/test/integration/fencing.spec.ts` | a stale owner (token 1) writes nothing after the job was re-claimed (token 2) | Adapted | same | claims the job by id (`claimById`) instead of the generic next-job claim; assertions unchanged |
| `worker/test/integration/fencing.spec.ts` | every batch renews the lease (heartbeat) | Adapted | same | claims the job by id (`claimById`) instead of the generic next-job claim; assertions unchanged |
| `worker/test/integration/fencing.spec.ts` | a completed or failed job cannot be written to, even with the right token | Adapted | same | claims the job by id (`claimById`) instead of the generic next-job claim; assertions unchanged |
| `worker/test/integration/isolation.spec.ts` | one running job per workspace; other workspaces proceed | Adapted | same | claims by id; a refused claim now reports why (`blocked` with the blocking job, `lease_live`, `attempts_exceeded`, `terminal`) instead of `null`, and the test asserts that reason |
| `worker/test/integration/isolation.spec.ts` | concurrent claimers racing on the same workspace → exactly one processing | Adapted | same | claims by id; a refused claim now reports why (`blocked` with the blocking job, `lease_live`, `attempts_exceeded`, `terminal`) instead of `null`, and the test asserts that reason |
| `worker/test/integration/isolation.spec.ts` | a live lease is never stolen; an expired one is reclaimed with a new fencing token | Adapted | same | claims by id; a refused claim now reports why (`blocked` with the blocking job, `lease_live`, `attempts_exceeded`, `terminal`) instead of `null`, and the test asserts that reason |
| `worker/test/integration/isolation.spec.ts` | a stalled job is resumed even when an older queued job of the same workspace exists | Adapted | same | claims by id; a refused claim now reports why (`blocked` with the blocking job, `lease_live`, `attempts_exceeded`, `terminal`) instead of `null`, and the test asserts that reason |
| `worker/test/integration/isolation.spec.ts` | more than MAX_ATTEMPTS claims → job failed, claim returns null | Adapted | same | claims by id; a refused claim now reports why (`blocked` with the blocking job, `lease_live`, `attempts_exceeded`, `terminal`) instead of `null`, and the test asserts that reason |
| `worker/test/integration/isolation.spec.ts` | releaseLease / failJob are fenced by the token | Adapted | same | claims by id; a refused claim now reports why (`blocked` with the blocking job, `lease_live`, `attempts_exceeded`, `terminal`) instead of `null`, and the test asserts that reason |
| `worker/test/integration/job-runner.spec.ts` | retries a batch blocked by a row lock (lock_timeout) and completes once the lock is released | Adapted | same | claims the job by id (`claimById`) instead of the generic next-job claim; assertions unchanged |
| `worker/test/integration/job-runner.spec.ts` | gives up after BATCH_MAX_TRANSIENT_RETRIES and releases the lease, keeping committed batches | Adapted | same | claims the job by id (`claimById`) instead of the generic next-job claim; assertions unchanged |
| `worker/test/integration/job-runner.spec.ts` | an aborted signal releases the lease between batches | Adapted | same | claims the job by id (`claimById`) instead of the generic next-job claim; assertions unchanged |
| `worker/test/integration/job-runner.spec.ts` | a non-transient error is recorded on the job and the lease released | Adapted | same | claims the job by id (`claimById`) instead of the generic next-job claim; assertions unchanged |
| `worker/test/integration/job-runner.spec.ts` | lost lease ends the loop without writing | Adapted | same | claims the job by id (`claimById`) instead of the generic next-job claim; assertions unchanged |
| `worker/test/integration/overlap.spec.ts` | overlapping date ranges: each overlapping opportunity gets exactly one bulk transition | Adapted | same | claims job 1 and job 2 by id and also asserts job 2 cannot be claimed while job 1 runs |
| `worker/test/integration/resume.spec.ts` | SIGKILL inside batch 4 leaves exactly 3 committed batches; a new owner finishes correctly | Adapted | same | the spawned worker receives the job through the queue (submit dispatches); the new owner claims by id |
| `worker/test/integration/resume.spec.ts` | SIGTERM: worker finishes its current batch, releases the lease and exits 0 | Adapted | same | the spawned worker receives the job through the queue; assertions unchanged |
| `worker/test/integration/resume.spec.ts` | a real worker process picks up a submitted job and completes it | Adapted | same | now proves delivery through BullMQ end to end |
| `worker/test/integration/shutdown.spec.ts` | SIGTERM mid-batch: the batch commits, the lease is released, exit 0; the job completes later | Adapted | same | the directly inserted job is dispatched to the queue for the spawned worker; the new owner claims by id |
| `worker/test/integration/snapshot.spec.ts` | SIGKILL inside chunk 3 leaves exactly 2 committed chunks; a new owner resumes from the cursor | Adapted | same | claims the job by id (`claimById`) instead of the generic next-job claim; assertions unchanged |
| `worker/test/integration/snapshot.spec.ts` | cutoff: opportunities created after submission are never snapshotted or moved | Adapted | same | claims the job by id (`claimById`) instead of the generic next-job claim; assertions unchanged |
| `worker/test/integration/snapshot.spec.ts` | edit-before-read: a record moved out of the filter before its chunk is read is not snapshotted | Adapted | same | claims the job by id (`claimById`) instead of the generic next-job claim; assertions unchanged |
| `worker/test/integration/snapshot.spec.ts` | cap: rows moved INTO the filter after submit are truncated at MAX_BULK_SIZE; the note survives a re-claim | Adapted | same | claims the job by id (`claimById`) instead of the generic next-job claim; assertions unchanged |
| `worker/test/integration/snapshot.spec.ts` | a stale owner cannot write a snapshot chunk (fenced) | Adapted | same | claims the job by id (`claimById`) instead of the generic next-job claim; assertions unchanged |
| `worker/test/unit/config.spec.ts` | applies documented defaults | Adapted | same | `POLL_INTERVAL_MS` removed; asserts the new Redis/BullMQ defaults |
| `worker/test/unit/config.spec.ts` | WORKER_DB_POOL_MAX defaults to concurrency + 1 | Kept | same |  |
| `worker/test/unit/config.spec.ts` | rejects BATCH_STATEMENT_TIMEOUT_MS >= lease | Kept | same |  |
| `worker/test/unit/config.spec.ts` | rejects non-integer values | Kept | same |  |
| `worker/test/unit/config.spec.ts` | CRASH_AFTER_BATCHES is parsed when set | Kept | same |  |
| `worker/test/unit/lifecycle.spec.ts` | aborts the runner, waits for it, ends the pool, exit 0 | Kept | same |  |
| `worker/test/unit/lifecycle.spec.ts` | slots that never finish → exit 1 after SHUTDOWN_TIMEOUT_MS, pool not awaited | Kept | same |  |
| `worker/test/unit/lifecycle.spec.ts` | is idempotent and a fatal trigger exits 1 | Kept | same |  |

## New in v3 (49)

| File | Test |
|---|---|
| `api/test/integration/dispatch.spec.ts` | Redis down: still 202, the job row exists, and the failure is logged as a warning with the job id |
| `api/test/integration/dispatch.spec.ts` | a job born completed (nothing matched) is not dispatched |
| `api/test/integration/dispatch.spec.ts` | a rejected submit (filter too broad) dispatches nothing |
| `api/test/integration/dispatch.spec.ts` | an identical resubmit returns the same job and leaves one message; a lost message is re-dispatched |
| `api/test/integration/dispatch.spec.ts` | submit dispatches exactly one message for the new job, with the versioned payload |
| `api/test/integration/dispatch.spec.ts` | the job row is committed before the message is dispatched |
| `api/test/unit/config.spec.ts` | validates the Redis settings used for dispatch |
| `api/test/unit/lifecycle.spec.ts` | a failing queue close is logged and does not change the exit code |
| `api/test/unit/lifecycle.spec.ts` | closes the queue connection after the HTTP drain and before the pool |
| `scripts/test/bench-pickup.spec.ts` | a job without a snapshot chunk (already snapshotted) starts with a move batch |
| `scripts/test/bench-pickup.spec.ts` | measures submit → first committed step and submit → first moved batch for its own job only |
| `scripts/test/bench-pickup.spec.ts` | returns nulls when the log has no line for the job |
| `shared/test/messaging.spec.ts` | accepts a v1 payload |
| `shared/test/messaging.spec.ts` | adds one message: jobId = bulk job id, versioned payload, removed on complete/fail |
| `shared/test/messaging.spec.ts` | can dispatch the same bulk job again once its message is gone (what the sweep relies on) |
| `shared/test/messaging.spec.ts` | fails fast (within the timeout) when Redis is unreachable |
| `shared/test/messaging.spec.ts` | is idempotent by jobId: a second dispatch is a no-op and leaves one message |
| `shared/test/messaging.spec.ts` | rejects a missing job id |
| `shared/test/messaging.spec.ts` | rejects a non-uuid job id |
| `shared/test/messaging.spec.ts` | rejects a non-uuid workspace id |
| `shared/test/messaging.spec.ts` | rejects a string |
| `shared/test/messaging.spec.ts` | rejects an unknown version |
| `shared/test/messaging.spec.ts` | rejects null |
| `shared/test/messaging.spec.ts` | rejects with DispatchTimeoutError when the queue does not answer in time |
| `shared/test/messaging.spec.ts` | retries forever, at most 2 s apart, so dispatch recovers soon after a long Redis outage |
| `shared/test/redis.spec.ts` | resetQueue removes every job of the test queue |
| `shared/test/redis.spec.ts` | round-trips a queue job to a worker (id and data intact) |
| `worker/test/integration/bullmq-recovery.spec.ts` | Redis down longer than the BullMQ lock (2 s) during a job: the worker reconnects, the job completes and later jobs still run |
| `worker/test/integration/bullmq-recovery.spec.ts` | Redis restarted during a job: the worker reconnects, the job completes and later jobs still run |
| `worker/test/integration/bullmq-recovery.spec.ts` | SIGKILL mid-move: another worker gets the redelivered message, waits out the lease and resumes |
| `worker/test/integration/bullmq-recovery.spec.ts` | SIGKILL mid-snapshot: another worker resumes the snapshot from the cursor and finishes the job |
| `worker/test/integration/bullmq-recovery.spec.ts` | SIGTERM mid-job: exit 0, message re-queued; another worker finishes without waiting for the lease |
| `worker/test/integration/isolation.spec.ts` | an unknown job id → not_found |
| `worker/test/integration/processor.spec.ts` | a blocked workspace job does not block jobs of other workspaces (one slot) |
| `worker/test/integration/processor.spec.ts` | attempt cap: a message for a job past MAX_ATTEMPTS fails the job and is dropped |
| `worker/test/integration/processor.spec.ts` | blocked: a job queued behind a running job of its workspace is delayed (not claimed) and runs once it is free |
| `worker/test/integration/processor.spec.ts` | claimed: the job is snapshotted, moved and completed inside the processor; the message is removed |
| `worker/test/integration/processor.spec.ts` | graceful shutdown: the batch commits, the lease is released, the message is re-queued and picked up at once |
| `worker/test/integration/processor.spec.ts` | invalid payload: the message is dropped with an error and nothing is claimed |
| `worker/test/integration/processor.spec.ts` | live lease: a redelivered job whose owner still holds the lease is delayed, never stolen; claimed after expiry |
| `worker/test/integration/processor.spec.ts` | non-transient error: recorded, lease released, message delayed with back-off; the next attempt completes |
| `worker/test/integration/processor.spec.ts` | terminal job: a message for a completed or failed job is dropped and the job is not touched |
| `worker/test/integration/processor.spec.ts` | unknown job: the message is dropped with a warning |
| `worker/test/integration/sweep.spec.ts` | a lost dispatch is re-dispatched by the sweep and the job completes |
| `worker/test/integration/sweep.spec.ts` | a round dispatches only what is missing: found counts claimable jobs, dispatched counts new messages |
| `worker/test/integration/sweep.spec.ts` | jobs that are not claimable (blocked, live lease, terminal) are never dispatched by the sweep |
| `worker/test/integration/sweep.spec.ts` | only one worker sweeps per round; leadership moves on when the leader stops |
| `worker/test/integration/sweep.spec.ts` | the sweep runs at worker start: a job inserted without any message is picked up at once |
| `worker/test/unit/config.spec.ts` | validates the Redis and BullMQ settings |

## Earlier: NestJS v1 → Express v2

Every test of the v1 suite mapped to its new file and name. The v1 list was saved from tag `v1-nest` before the port (`npm test -- --listTests` plus `--verbose`) and compared with a `--verbose` run of this branch.

- v1 baseline: **114** tests in 15 files, all passing.
- v2: **183** tests, all passing: every baseline test below plus **69** new ones.
- Deleted without a replacement: **none**. Renames are explained in the Notes column.

What changed in how tests run (the behaviour under test did not change):

- The Nest test module (`createTestApp`) is replaced by the real Express app, built by the same composition root as production (`api/test/helpers/app.ts`).
- The test-only `/__probe` controller of the workspace-guard tests is gone, so the app has no test routes. The same four cases probe real tenant routes, and "lowercased id" is checked on the created opportunity's `workspaceId`.
- Worker tests call `JobClaimService` and `BulkMoveService` (from `createWorker`) instead of the free functions `claimJob`, `runBatch` and `processJob`. Log assertions read pino JSON lines.
- `progress.spec` is in the api package. It drives jobs with a repository-level job driver (`shared/test/fixtures/job-driver.ts`, the same fenced batch transaction), so api tests do not depend on the worker package.
- The `isTransient` cases of `job-runner.spec` sit next to `isTransient` in `shared/test/pg-errors.spec.ts`. The HTTP-scoping case of `isolation.spec` is in `api/test/integration/isolation.spec.ts`.

### Mapping

| v1 file | v1 test | v2 file | v2 test | Notes |
|---|---|---|---|---|
| `test/seed.spec.ts` | large workspace: 20,000 rows with exact per-stage proportions | `scripts/test/seed.spec.ts` | same |  |
| `test/seed.spec.ts` | 5 small workspaces with the documented sizes | `scripts/test/seed.spec.ts` | same |  |
| `test/seed.spec.ts` | status is consistent with stage; benchmark source set is exact | `scripts/test/seed.spec.ts` | same |  |
| `test/seed.spec.ts` | 40 fixed owners, values and dates in the documented ranges | `scripts/test/seed.spec.ts` | same |  |
| `test/seed.spec.ts` | refuses to seed over existing rows without --reset | `scripts/test/seed.spec.ts` | same |  |
| `test/seed.spec.ts` | --if-empty skips an already-seeded database without touching data (safe on container restart) | `scripts/test/seed.spec.ts` | same |  |
| `test/seed.spec.ts` | --if-empty seeds an empty database | `scripts/test/seed.spec.ts` | same |  |
| `test/seed.spec.ts` | --reset is idempotent and values are reproducible (setseed) | `scripts/test/seed.spec.ts` | same |  |
| `test/seed.spec.ts` | large workspace: 500,000 rows, exactly 50,000 qualified/open | `scripts/test/seed.spec.ts` | same |  |
| `test/resume.spec.ts` | SIGKILL inside batch 4 leaves exactly 3 committed batches; a new owner finishes correctly | `worker/test/integration/resume.spec.ts` | same |  |
| `test/resume.spec.ts` | SIGTERM: worker finishes its current batch, releases the lease and exits 0 | `worker/test/integration/resume.spec.ts` | same |  |
| `test/resume.spec.ts` | a real worker process picks up a submitted job and completes it | `worker/test/integration/resume.spec.ts` | same |  |
| `test/job-runner.spec.ts` | 55P03 is transient | `shared/test/pg-errors.spec.ts` | same |  |
| `test/job-runner.spec.ts` | 57014 is transient | `shared/test/pg-errors.spec.ts` | same |  |
| `test/job-runner.spec.ts` | 40P01 is transient | `shared/test/pg-errors.spec.ts` | same |  |
| `test/job-runner.spec.ts` | 40001 is transient | `shared/test/pg-errors.spec.ts` | same |  |
| `test/job-runner.spec.ts` | 57P01 is transient | `shared/test/pg-errors.spec.ts` | same |  |
| `test/job-runner.spec.ts` | 08006 is transient | `shared/test/pg-errors.spec.ts` | same |  |
| `test/job-runner.spec.ts` | 08003 is transient | `shared/test/pg-errors.spec.ts` | same |  |
| `test/job-runner.spec.ts` | connection-level node errors are transient | `shared/test/pg-errors.spec.ts` | same |  |
| `test/job-runner.spec.ts` | 23505 is not transient | `shared/test/pg-errors.spec.ts` | same |  |
| `test/job-runner.spec.ts` | 23514 is not transient | `shared/test/pg-errors.spec.ts` | same |  |
| `test/job-runner.spec.ts` | 22P02 is not transient | `shared/test/pg-errors.spec.ts` | same |  |
| `test/job-runner.spec.ts` | undefined is not transient | `shared/test/pg-errors.spec.ts` | same |  |
| `test/job-runner.spec.ts` | retries a batch blocked by a row lock (lock_timeout) and completes once the lock is released | `worker/test/integration/job-runner.spec.ts` | same |  |
| `test/job-runner.spec.ts` | gives up after BATCH_MAX_TRANSIENT_RETRIES and releases the lease, keeping committed batches | `worker/test/integration/job-runner.spec.ts` | same |  |
| `test/job-runner.spec.ts` | stopping() releases the lease between batches | `worker/test/integration/job-runner.spec.ts` | an aborted signal releases the lease between batches | the `stopping()` callback became the `AbortSignal` the runner honours |
| `test/job-runner.spec.ts` | a non-transient error is recorded on the job and the lease released | `worker/test/integration/job-runner.spec.ts` | same |  |
| `test/job-runner.spec.ts` | lost lease ends the loop without writing | `worker/test/integration/job-runner.spec.ts` | same |  |
| `test/concurrent-edit.spec.ts` | opportunities moved manually after the snapshot are skipped, keep the manual stage | `worker/test/integration/concurrent-edit.spec.ts` | same | §9: "after the snapshot" now means after the snapshot phase ran, so the test runs that phase before the manual moves |
| `test/concurrent-edit.spec.ts` | manual moves fired while the job runs always win; bulk never lands after a manual move | `worker/test/integration/concurrent-edit.spec.ts` | same | runs the snapshot phase first, then races the move phase as before |
| `test/idempotency.spec.ts` | creates a queued job with Location header and a snapshot of exactly the matching rows | `api/test/integration/idempotency.spec.ts` | creates a queued job with Location header; the snapshot phase captures exactly the matching rows | intentionally replaced (§9): submit no longer inserts items; the same rows are asserted after the snapshot phase |
| `test/idempotency.spec.ts` | applies owner, value-range (inclusive) and created-range (from inclusive, to exclusive) predicates | `api/test/integration/idempotency.spec.ts` | same |  |
| `test/idempotency.spec.ts` | excludes opportunities already in the target stage | `api/test/integration/idempotency.spec.ts` | same |  |
| `test/idempotency.spec.ts` | empty snapshot → job created directly as completed with totalCount 0 | `api/test/integration/idempotency.spec.ts` | same |  |
| `test/idempotency.spec.ts` | 20 parallel identical submits → all 202, one job, one snapshot | `api/test/integration/idempotency.spec.ts` | same |  |
| `test/idempotency.spec.ts` | retry while queued, then while processing → same job, replayed, Idempotent-Replayed header | `api/test/integration/idempotency.spec.ts` | same |  |
| `test/idempotency.spec.ts` | same request after the job completed → a NEW job over only the rows matching now | `api/test/integration/idempotency.spec.ts` | same |  |
| `test/idempotency.spec.ts` | same filter written differently (number vs decimal string, key order) → same job | `api/test/integration/idempotency.spec.ts` | same |  |
| `test/idempotency.spec.ts` | filter matching more than MAX_BULK_SIZE → 422 FILTER_TOO_BROAD and no job row | `api/test/integration/idempotency.spec.ts` | same |  |
| `test/idempotency.spec.ts` | exactly MAX_BULK_SIZE matches is accepted | `api/test/integration/idempotency.spec.ts` | same |  |
| `test/idempotency.spec.ts` | empty filter → 400 VALIDATION_ERROR, nothing created | `api/test/integration/idempotency.spec.ts` | same |  |
| `test/idempotency.spec.ts` | missing filter → 400 VALIDATION_ERROR, nothing created | `api/test/integration/idempotency.spec.ts` | same |  |
| `test/idempotency.spec.ts` | invalid target → 400 VALIDATION_ERROR, nothing created | `api/test/integration/idempotency.spec.ts` | same |  |
| `test/idempotency.spec.ts` | stage === target → 400 VALIDATION_ERROR, nothing created | `api/test/integration/idempotency.spec.ts` | same |  |
| `test/idempotency.spec.ts` | invalid filter stage → 400 VALIDATION_ERROR, nothing created | `api/test/integration/idempotency.spec.ts` | same |  |
| `test/idempotency.spec.ts` | invalid status → 400 VALIDATION_ERROR, nothing created | `api/test/integration/idempotency.spec.ts` | same |  |
| `test/idempotency.spec.ts` | invalid owner → 400 VALIDATION_ERROR, nothing created | `api/test/integration/idempotency.spec.ts` | same |  |
| `test/idempotency.spec.ts` | valueMin > valueMax → 400 VALIDATION_ERROR, nothing created | `api/test/integration/idempotency.spec.ts` | same |  |
| `test/idempotency.spec.ts` | bad money → 400 VALIDATION_ERROR, nothing created | `api/test/integration/idempotency.spec.ts` | same |  |
| `test/idempotency.spec.ts` | createdFrom >= createdTo → 400 VALIDATION_ERROR, nothing created | `api/test/integration/idempotency.spec.ts` | same |  |
| `test/idempotency.spec.ts` | relative / no-offset date → 400 VALIDATION_ERROR, nothing created | `api/test/integration/idempotency.spec.ts` | same |  |
| `test/idempotency.spec.ts` | not a date → 400 VALIDATION_ERROR, nothing created | `api/test/integration/idempotency.spec.ts` | same |  |
| `test/idempotency.spec.ts` | unknown filter field → 400 VALIDATION_ERROR, nothing created | `api/test/integration/idempotency.spec.ts` | same |  |
| `test/idempotency.spec.ts` | unknown top-level field → 400 VALIDATION_ERROR, nothing created | `api/test/integration/idempotency.spec.ts` | same |  |
| `test/isolation.spec.ts` | one running job per workspace; other workspaces proceed | `worker/test/integration/isolation.spec.ts` | same |  |
| `test/isolation.spec.ts` | concurrent claimers racing on the same workspace → exactly one processing | `worker/test/integration/isolation.spec.ts` | same |  |
| `test/isolation.spec.ts` | a live lease is never stolen; an expired one is reclaimed with a new fencing token | `worker/test/integration/isolation.spec.ts` | same |  |
| `test/isolation.spec.ts` | a stalled job is resumed even when an older queued job of the same workspace exists | `worker/test/integration/isolation.spec.ts` | same |  |
| `test/isolation.spec.ts` | more than MAX_ATTEMPTS claims → job failed, claim returns null | `worker/test/integration/isolation.spec.ts` | same |  |
| `test/isolation.spec.ts` | releaseLease / failJob are fenced by the token | `worker/test/integration/isolation.spec.ts` | same |  |
| `test/isolation.spec.ts` | another workspace's opportunity is 404 and list never leaks rows | `api/test/integration/isolation.spec.ts` | same |  |
| `test/foundation.spec.ts` | missing header → 400 INVALID_WORKSPACE_HEADER | `api/test/integration/foundation.spec.ts` | same |  |
| `test/foundation.spec.ts` | non-uuid header → 400 INVALID_WORKSPACE_HEADER | `api/test/integration/foundation.spec.ts` | same |  |
| `test/foundation.spec.ts` | unknown workspace → 404 WORKSPACE_NOT_FOUND | `api/test/integration/foundation.spec.ts` | same |  |
| `test/foundation.spec.ts` | known workspace → handler receives the id (lowercased) | `api/test/integration/foundation.spec.ts` | same |  |
| `test/foundation.spec.ts` | creates with defaults and returns money as a string | `api/test/integration/foundation.spec.ts` | same |  |
| `test/foundation.spec.ts` | accepts decimal strings and explicit stage/status | `api/test/integration/foundation.spec.ts` | same |  |
| `test/foundation.spec.ts` | rejects invalid body {"name":"x","value":-1,"ownerId":"00000000-0000-4000-8000-00000000000a"} with 400 VALIDATION_ERROR | `api/test/integration/foundation.spec.ts` | same |  |
| `test/foundation.spec.ts` | rejects invalid body {"name":"x","value":"1.234","ownerId":"00000000-0000-4000-8000-00000000000a"} with 400 VALIDATION_ERROR | `api/test/integration/foundation.spec.ts` | same |  |
| `test/foundation.spec.ts` | rejects invalid body {"name":"x","value":"10","ownerId":"00000000-0000-4000-8000-00000000000a","stage":"bogus"} with 400 VALIDATION_ERROR | `api/test/integration/foundation.spec.ts` | same |  |
| `test/foundation.spec.ts` | rejects invalid body {"name":"x","value":"10","ownerId":"not-a-uuid"} with 400 VALIDATION_ERROR | `api/test/integration/foundation.spec.ts` | same |  |
| `test/foundation.spec.ts` | rejects invalid body {"name":"x","value":"10","ownerId":"00000000-0000-4000-8000-00000000000a","extra":1} with 400 VALIDATION_ERROR | `api/test/integration/foundation.spec.ts` | same |  |
| `test/foundation.spec.ts` | rejects invalid body {"value":"10","ownerId":"00000000-0000-4000-8000-00000000000a"} with 400 VALIDATION_ERROR | `api/test/integration/foundation.spec.ts` | same |  |
| `test/foundation.spec.ts` | moves, bumps version and writes one manual transition | `api/test/integration/foundation.spec.ts` | same |  |
| `test/foundation.spec.ts` | same stage is a no-op: 200, no transition, no version bump | `api/test/integration/foundation.spec.ts` | same |  |
| `test/foundation.spec.ts` | invalid target stage → 400 | `api/test/integration/foundation.spec.ts` | same |  |
| `test/foundation.spec.ts` | unknown id, non-uuid id, or another workspace's opportunity → 404 and nothing changes | `api/test/integration/foundation.spec.ts` | same |  |
| `test/foundation.spec.ts` | lists one stage with keyset pagination, scoped to the workspace | `api/test/integration/foundation.spec.ts` | same |  |
| `test/foundation.spec.ts` | defaults limit to 50 and validates stage / limit | `api/test/integration/foundation.spec.ts` | same |  |
| `test/progress.spec.ts` | queued → running with committed counts → completed | `api/test/integration/progress.spec.ts` | queued → snapshotting → moving with committed counts → completed | §9: adds the snapshotting/moving phases; `remainingCount` is null until the snapshot is done |
| `test/progress.spec.ts` | waiting: queued behind another running job of the same workspace (blockedByJobId) | `api/test/integration/progress.spec.ts` | same |  |
| `test/progress.spec.ts` | stalled: processing with an expired lease (worker died) | `api/test/integration/progress.spec.ts` | same |  |
| `test/progress.spec.ts` | failed: shows the error | `api/test/integration/progress.spec.ts` | same |  |
| `test/progress.spec.ts` | another workspace's job, an unknown id, or a non-uuid → 404 BULK_JOB_NOT_FOUND | `api/test/integration/progress.spec.ts` | same |  |
| `test/overlap.spec.ts` | overlapping date ranges: each overlapping opportunity gets exactly one bulk transition | `worker/test/integration/overlap.spec.ts` | same | §9: job 2 snapshots after job 1 ran, so the overlap is no longer matched (total 400, skipped 0 instead of 600/200); the asserted property (one bulk transition per row) is unchanged |
| `test/fencing.spec.ts` | a stale owner (token 1) writes nothing after the job was re-claimed (token 2) | `worker/test/integration/fencing.spec.ts` | same |  |
| `test/fencing.spec.ts` | every batch renews the lease (heartbeat) | `worker/test/integration/fencing.spec.ts` | same |  |
| `test/fencing.spec.ts` | a completed or failed job cannot be written to, even with the right token | `worker/test/integration/fencing.spec.ts` | same |  |
| `test/migrations.spec.ts` | creates all tables | `scripts/test/migrations.spec.ts` | same |  |
| `test/migrations.spec.ts` | creates every named index, with the partial predicates | `scripts/test/migrations.spec.ts` | same |  |
| `test/migrations.spec.ts` | is idempotent: migrating again applies nothing | `scripts/test/migrations.spec.ts` | same |  |
| `test/smoke.spec.ts` | reaches the test database | `shared/test/smoke.spec.ts` | shared: reaches the test database | one smoke test per package now |
| `test/config.spec.ts` | applies documented defaults | `api/test/unit/config.spec.ts` | same |  |
| `test/config.spec.ts` | WORKER_DB_POOL_MAX defaults to concurrency + 1 | `worker/test/unit/config.spec.ts` | same |  |
| `test/config.spec.ts` | rejects BATCH_STATEMENT_TIMEOUT_MS >= lease | `worker/test/unit/config.spec.ts` | same |  |
| `test/config.spec.ts` | rejects non-integer values | `worker/test/unit/config.spec.ts` | same |  |
| `test/config.spec.ts` | has 12 ordered stages and validates membership | `shared/test/domains.spec.ts` | same |  |
| `test/job-health.spec.ts` | completed ← {"status":"completed","lockedUntil":null,"blockedBy":null} | `api/test/unit/bulk-job.health.spec.ts` | completed ← {"status":"completed","lockedUntil":null} blockedBy=null | `deriveHealth(job, dbNow, blockedBy)`; same case |
| `test/job-health.spec.ts` | failed ← {"status":"failed","lockedUntil":null,"blockedBy":null} | `api/test/unit/bulk-job.health.spec.ts` | failed ← {"status":"failed","lockedUntil":null} blockedBy=null | `deriveHealth(job, dbNow, blockedBy)`; same case |
| `test/job-health.spec.ts` | waiting ← {"status":"queued","lockedUntil":null,"blockedBy":"some-job"} | `api/test/unit/bulk-job.health.spec.ts` | waiting ← {"status":"queued","lockedUntil":null} blockedBy=some-job | `deriveHealth(job, dbNow, blockedBy)`; same case |
| `test/job-health.spec.ts` | queued ← {"status":"queued","lockedUntil":null,"blockedBy":null} | `api/test/unit/bulk-job.health.spec.ts` | queued ← {"status":"queued","lockedUntil":null} blockedBy=null | `deriveHealth(job, dbNow, blockedBy)`; same case |
| `test/job-health.spec.ts` | running ← {"status":"processing","lockedUntil":"2026-01-01T00:00:20.000Z","blockedBy":null} | `api/test/unit/bulk-job.health.spec.ts` | running ← {"status":"processing","lockedUntil":"2026-01-01T00:00:20.000Z"} blockedBy=null | `deriveHealth(job, dbNow, blockedBy)`; same case |
| `test/job-health.spec.ts` | running ← {"status":"processing","lockedUntil":"2026-01-01T00:00:10.000Z","blockedBy":null} | `api/test/unit/bulk-job.health.spec.ts` | running ← {"status":"processing","lockedUntil":"2026-01-01T00:00:10.000Z"} blockedBy=null | `deriveHealth(job, dbNow, blockedBy)`; same case |
| `test/job-health.spec.ts` | stalled ← {"status":"processing","lockedUntil":"2026-01-01T00:00:05.000Z","blockedBy":null} | `api/test/unit/bulk-job.health.spec.ts` | stalled ← {"status":"processing","lockedUntil":"2026-01-01T00:00:05.000Z"} blockedBy=null | `deriveHealth(job, dbNow, blockedBy)`; same case |
| `test/job-health.spec.ts` | stalled ← {"status":"processing","lockedUntil":null,"blockedBy":null} | `api/test/unit/bulk-job.health.spec.ts` | stalled ← {"status":"processing","lockedUntil":null} blockedBy=null | `deriveHealth(job, dbNow, blockedBy)`; same case |
| `test/canonicalize.spec.ts` | normalises money to 2-decimal strings without floating point | `api/test/unit/request-hash.spec.ts` | same |  |
| `test/canonicalize.spec.ts` | normalises dates to UTC ISO with milliseconds and lowercases ownerId | `api/test/unit/request-hash.spec.ts` | same |  |
| `test/canonicalize.spec.ts` | emits keys in fixed order and omits absent ones | `api/test/unit/request-hash.spec.ts` | same |  |
| `test/canonicalize.spec.ts` | {valueMin: 100} and {valueMin: "100.00"} hash equal | `api/test/unit/request-hash.spec.ts` | same |  |
| `test/canonicalize.spec.ts` | request key order does not matter | `api/test/unit/request-hash.spec.ts` | same |  |
| `test/canonicalize.spec.ts` | equivalent instants in different offsets hash equal | `api/test/unit/request-hash.spec.ts` | same |  |
| `test/canonicalize.spec.ts` | workspace id case does not matter | `api/test/unit/request-hash.spec.ts` | same |  |
| `test/canonicalize.spec.ts` | different targetStage, workspace or filter → different hash | `api/test/unit/request-hash.spec.ts` | same |  |

### New tests in v2

**`api/test/integration/http.spec.ts`**

- GET /healthz → 200 ok without a workspace header
- GET /readyz → 200 ready without a workspace header
- echoes a client-supplied id of at most 128 chars
- generates a UUID when absent or longer than 128 chars, also on errors
- unknown route → 404 ROUTE_NOT_FOUND
- malformed JSON → 400 INVALID_JSON
- body over 100kb → 413 PAYLOAD_TOO_LARGE
- validation errors summarise the zod issues as `path: message` and include details
- unexpected error → 500 INTERNAL_ERROR with a generic message (no SQL, no stack)

**`api/test/integration/idempotency.spec.ts`**

- submit is O(1) in the job size: 202 with the count seen at submit, and no items inserted

**`api/test/integration/shutdown.spec.ts`**

- drains in-flight requests, answers 503 meanwhile, then ends the pool and exits 0

**`api/test/unit/bulk-job.health.spec.ts`**

- is null before start or with no elapsed time, else rounded to 0.1
- phase is snapshotting/moving only while processing
- size is the count seen at submit until the snapshot is done, then the snapshot total

**`api/test/unit/config.spec.ts`**

- parses integers strictly

**`api/test/unit/lifecycle.spec.ts`**

- clean drain: close → closeIdle, pool ended, exit 0
- waits for in-flight requests, then exits 0
- timeout: a drain that never finishes → closeAllConnections and exit code 1
- is idempotent: a repeated signal reuses the same shutdown
- fatal trigger → exit 1 even when the drain is clean
- shutdown middleware: once shutting down, new requests get 503 SERVICE_UNAVAILABLE with Retry-After and Connection: close
- shutdown middleware: every 503 it sends is logged (the gate runs before the request logger)

**`scripts/test/seed.spec.ts`**

- parses profile and flags, rejects contradictions

**`scripts/test/signals.spec.ts`**

- seed: SIGTERM mid-run → rollback, nothing changed, exit 143 with a log line

**`scripts/test/smoke.spec.ts`**

- scripts: reaches the test database

**`shared/test/db.spec.ts`**

- commits on success and rolls back on throw
- applies lock_timeout and statement_timeout for the transaction only
- statement_timeout actually cancels (57014)
- rejects timeout 0 before touching the DB
- rejects timeout -1 before touching the DB
- rejects timeout 1.5 before touching the DB
- rejects timeout NaN before touching the DB
- numeric → string, bigint → number
- emits numbered parameters only, in canonical order
- empty filter → no predicates

**`shared/test/domains.spec.ts`**

- 100 → 100.00
- "100.5" → 100.50
- "0007.1" → 7.10
- 0.1 → 0.10
- " 12 " → 12.00
- rejects -1
- rejects "1.234"
- rejects 1e+21
- rejects null
- rejects "abc"
- rejects null
- rejects {}
- moneyToCents compares exactly

**`shared/test/repositories.spec.ts`**

- insertIfAbsent dedupes active requests by hash
- fence renews the lease only for the current token
- guardedBulkMove moves only unchanged versions and writes their transitions

**`shared/test/utils.spec.ts`**

- carries status, code and exposure
- waits
- ends immediately on abort
- returns at once if already aborted

**`worker/test/integration/fairness.spec.ts`**

- A queues 3 jobs, B queues 1 later; one slot claims A1, B1, A2, A3 (B is not starved behind A)
- the claim stamps the workspace as served in the same statement
- an expired-lease reclaim is chosen before any queued job, even of a never-served workspace

**`worker/test/integration/shutdown.spec.ts`**

- SIGTERM mid-batch: the batch commits, the lease is released, exit 0; the job completes later

**`worker/test/integration/snapshot.spec.ts`**

- SIGKILL inside chunk 3 leaves exactly 2 committed chunks; a new owner resumes from the cursor
- cutoff: opportunities created after submission are never snapshotted or moved
- edit-before-read: a record moved out of the filter before its chunk is read is not snapshotted
- cap: rows moved INTO the filter after submit are truncated at MAX_BULK_SIZE; the note survives a re-claim
- a stale owner cannot write a snapshot chunk (fenced)

**`worker/test/unit/config.spec.ts`**

- applies documented defaults
- CRASH_AFTER_BATCHES is parsed when set

**`worker/test/unit/lifecycle.spec.ts`**

- aborts the runner, waits for it, ends the pool, exit 0
- slots that never finish → exit 1 after SHUTDOWN_TIMEOUT_MS, pool not awaited
- is idempotent and a fatal trigger exits 1
