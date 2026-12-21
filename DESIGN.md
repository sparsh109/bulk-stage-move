# Design — Bulk Stage Move

## 1. Overview

```
Client ──HTTP──▶ api (Express 5) ──────────────┐   validate · canonicalise · dedupe (ON CONFLICT)
                                                ▼   bounded count · progress reads
                                     PostgreSQL (single source of truth)
                                                ▲   claim (FOR UPDATE SKIP LOCKED, fair order) · fenced
worker (plain Node, N slots) ───────────────────┘   snapshot chunks, then version-guarded 500-row batches
```

npm workspaces: `shared` (migrations, **all SQL** in repositories, domain rules), `api`, `worker` and
`scripts`, each importing only `shared` (lint-enforced). `api` and `worker` are separate processes with
**separate connection pools**. Postgres is the only datastore, and `bulk_jobs` is the queue. **Why no queue:**
job state, dedupe, leases, progress and both cursors must live in Postgres anyway, so a broker would only be a
wake-up signal. Adding one would create a DB/queue dual write that needs an outbox. Crash recovery would
*still* need the DB polling sweep for expired leases, so a broker adds components without removing any.
Polling costs one indexed query per idle slot per second (see Appendix B for the queue variant).

## 2. Chunking and the cursors

Submit is **O(1) in the job size**. One transaction inserts the job row (`snapshot_cutoff = now()`), runs a
bounded count (`LIMIT cap + 1`: over the cap → rollback and 422; zero → the job completes immediately) and
stores `matched_at_submit`. No items are written in the request. A claimed job then runs two phases, each a
loop of **one-transaction steps** that start with the same fence:

1. **Fence and heartbeat:** `UPDATE bulk_jobs SET locked_until = … WHERE id AND status='processing' AND
   attempt_count = token`. Zero rows → lease lost → roll back and stop.
2. **Snapshot chunk** (until `snapshot_done`): read the next 2,000 matching ids after `snapshot_cursor`
   (keyset on `ix_opp_ws_id`, `created_at <= cutoff`), insert them as items with their current `stage` and
   `version` (`ON CONFLICT DO NOTHING`), advance the cursor and `total_count`. Capped at `MAX_BULK_SIZE`.
3. **Move batch:** read the next 500 `pending` items, apply the guarded `UPDATE opportunities` and `INSERT`
   the transitions in one CTE, mark items `moved` / `skipped_conflict`, increment the counters.

There are two cursors, and both *are* committed data: **`snapshot_cursor`** (the last id scanned) and
**`status = 'pending'`** (the partial index `ix_items_pending`, which shrinks as the job runs). A kill
mid-step rolls the whole step back. The resume tests SIGKILL the worker inside chunk 3 and inside batch 4 and
find exactly 2 chunks / 3 batches committed. Counters are written in the same transaction as the items, so they
can never drift, and `CHECK (moved + skipped <= total)` turns a counting bug into a loud failure.

## 3. Idempotency model

- **Key:** a server-side SHA-256 of the *canonical* request (`v`, workspace, filter, target), stored in
  `bulk_jobs.request_hash`. Canonicalisation fixes key order, lowercases UUIDs, normalises money to
  2-decimal strings without floats (`100` ≡ `"100.00"`), and converts dates to UTC ISO with milliseconds.
- **Guard:** the partial unique index `uq_active_request (workspace_id, request_hash) WHERE status IN
  ('queued','processing')`.
- **Insert-first:** the job row is inserted *before* the count, using `ON CONFLICT DO NOTHING`. A concurrent
  duplicate blocks on the index until the first transaction commits, then returns the existing job with
  **202 and `Idempotent-Replayed: true`, never 409**. A retry must get the same answer as the original,
  because the client cannot tell "my request failed" from "it already exists". If the first transaction
  rolls back (a 422), the waiter proceeds on its own and gets the same deterministic answer.
- **Per item:** `PRIMARY KEY (job_id, opportunity_id)` on items and `uq_transition_job_opp` on transitions,
  so an opportunity is moved at most once per job, and a replayed snapshot chunk inserts nothing.
- **Where a retry still slips through:** a retry *after* completion creates a new job, which only touches rows
  that match at that moment (usually none). The fix is an optional client `Idempotency-Key`.

## 4. Concurrency on a single opportunity

Every write bumps `opportunities.version`. A **manual move is unconditional**: `SELECT … FOR UPDATE`, update,
bump, write the transition. The **bulk move is guarded** by `o.version = expected_version`, captured when the
row was snapshotted. Under READ COMMITTED a row being changed by a manual move is re-evaluated after that lock
is released, fails the predicate and is recorded as `skipped_conflict`:

- **Manual first:** bulk skips the row and the user's stage stays.
- **Bulk first:** the manual move waits at most one batch commit and then applies on top, as the later intent.

The rule is that **fresh explicit intent beats stale filter intent**. The same guard handles **overlapping
jobs** (the second skips what the first moved) and **zombie workers**: the fencing token makes a worker whose
lease was re-claimed write nothing, and the job-row lock taken by the fence serialises it against the new owner.
The race test asserts that no bulk transition ever follows a manual one, ordered by transition identity because
`now()` is the transaction *start* time.

## 5. Snapshot vs live

A job moves **the opportunities that existed at submission (`created_at <= cutoff`) and match the filter when
their chunk is read**; each item's version is captured at that moment. Records created after submit are never
moved. A record edited before its chunk is read is judged as edited (out of the filter → not moved); one edited
after is protected by the version guard (skipped). If rows moved *into* the filter after submit, the snapshot
stops at `MAX_BULK_SIZE` and records `snapshot truncated at cap`; the job still completes. In exchange the job
gets a stable `totalCount` once `phase` is `moving`, exact progress (`remaining = total − moved − skipped`) and a
deterministic resume. v1 read the whole set in one statement inside the request; that was the first thing to
break at 10× (§7) and is now gone.

## 6. Isolation

1. `uq_one_running_per_ws` allows **one running job per workspace**, enforced by the database and holding under
   racing claimers.
2. `WORKER_CONCURRENCY` slots per process give a global cap of replicas × slots.
3. Separate processes and **separate pools**: the API pool (20) can never be drained by bulk work.
4. 500-row batches hold row locks for milliseconds; `BATCH_PAUSE_MS` bounds each job's write rate.
5. `lock_timeout` (2 s) makes bulk back off instead of queueing behind interactive writers;
   `statement_timeout` (10 s) is shorter than the lease (30 s), so a step never outlives its lease.
6. **Fair scheduling:** reclaims (expired leases) first, then queued jobs of the **least-recently-served
   workspace** (`workspaces.last_bulk_claim_at NULLS FIRST`), then age. The timestamp is stamped in the same
   statement as the claim. A workspace with three queued jobs no longer blocks one that submits later.
7. Every query is scoped by `workspace_id`; other workspaces' rows are a 404.

**Liveness fix to the original claim SQL:** a *queued* job is blocked by any `processing` job of its
workspace, live or expired; a stalled job only by a live one. Otherwise an older queued job is picked ahead of
a stalled one of the same workspace, hits `uq_one_running_per_ws` on every poll, and the stalled job is never
resumed (`isolation.spec`).

**Holes:** workspaces share Postgres CPU, IO and WAL. Fairness is per claim, not per row: a running job keeps
its slot until it finishes, with no preemption or weighting, so when every slot is busy with long jobs a new
small job still waits for the next free slot. One job cannot use more than one worker.

**Graceful shutdown:** the API flips readiness, answers new requests with 503 + `Retry-After`, drains in-flight
requests and exits 0 (1 after `SHUTDOWN_TIMEOUT_MS`). The worker stops claiming, lets the current step commit
and **releases** its lease, so another worker resumes at once instead of after the lease expires.

## 7. What breaks at 10× (a 500K move on 20M rows)

1. **Fixed: the snapshot in the request transaction.** Submit is now O(1) and the snapshot runs as fenced
   2,000-row chunks in the worker. BENCHMARKS.md measures submit latency at 50K and a 500K move.
2. **Next limit: one worker per job.** Throughput is one batch stream per job. Fix: split a job's items into
   ranges (for example by hash of `opportunity_id`) that several workers lease independently, each with its own
   fence and pending cursor.
3. **Growth of `bulk_job_items` and `opportunity_transitions`:** partition by time or job, add retention, and
   drop finished jobs' items after N days.
4. **Index write amplification:** every move rewrites all `ix_opp_*` entries, and stage is indexed so moves
   cannot be HOT updates. Benchmark-driven pacing and fewer or partial indexes first; partitioning later.

## 8. With another week (ranked)

1. Range-split parallelism within a job (§7.2).
2. Optional client `Idempotency-Key` (closes the after-completion retry gap).
3. Adaptive pacing driven by interactive p95 (back off when the API slows).
4. Cancel endpoint (`cancelling` → the worker stops at the next fence).
5. `LISTEN/NOTIFY` for instant pickup, with polling kept for recovery.
6. Autoscaling workers on runnable-workspace count, capped by the DB write budget. Scale-in is safe thanks to
   lease release, fencing and the cursors.
7. `GET /bulk-jobs/:id/items?status=skipped_conflict` so users can see what was skipped.

---

## Appendix A. Beyond 10×: 1M organisations

- **Tenant cells.** Each cell is its own Postgres + API + workers; a thin workspace→cell router sends each
  request to its cell. The whole current design runs unchanged inside a cell, and a bad tenant or a migration
  affects one cell. Large tenants get their own cell; small ones are packed.
- **Range-split parallelism** within a job (§7.2), so a single 500K move is not limited to one worker.
- **Partitioning + retention** for `opportunity_transitions` (by time) and `bulk_job_items` (by job / time),
  with finished jobs' items dropped after a retention window.
- **Events:** stage changes written to an outbox table in the same transaction, relayed to Kafka for
  automations and analytics. Downstream consumers never sit on the write path.
- **Dispatch:** at a large fleet size, per-cell dispatch or a queue replaces every worker polling the DB.
- **PgBouncer** (transaction mode) in front of each cell's Postgres; per-tier limits (max job size, concurrent
  jobs, pacing) per plan.

## Appendix B. Queue variant (not built)

With BullMQ: `jobId = bulk_job_id` (dedupe on enqueue), and the queue job stays active while the bulk job runs,
so a crash triggers BullMQ's stall redelivery. A job blocked by the per-workspace cap is re-added with a delay;
`concurrency` provides backpressure. Postgres remains the owner of job state, cursors, counters and fencing.
A sweep is still needed for a publish lost after commit. **Why not built:** no correctness gain, and it adds a
dual write and two components (Redis, the sweep) to remove a one-query-per-second poll.
