# Design — Bulk Stage Move

## 1. Overview

```
Client ──HTTP──▶ api (NestJS) ─────────────────┐   validate · canonicalise · dedupe (ON CONFLICT)
                                                ▼   snapshot INSERT…SELECT · progress reads
                                     PostgreSQL (single source of truth)
                                                ▲   claim (FOR UPDATE SKIP LOCKED) · fenced,
worker (NestJS, N slots) ───────────────────────┘   version-guarded 500-row batches · pacing
```

There is one repository and one image, deployed as two processes (`api`, `worker`) with **separate
connection pools**. Postgres is the only datastore, and `bulk_jobs` is the queue. **Why no queue:** job
state, dedupe, leases, progress and the resume cursor must live in Postgres anyway, so a broker would only be
a wake-up signal. Adding one would create a DB/queue dual write that needs an outbox. Crash recovery would
*still* need the DB polling sweep for expired leases, so a broker adds components without removing any.
Polling costs one indexed query per idle slot per second.

## 2. Chunking and the cursor

On submit, the API materialises the matching set into `bulk_job_items(job_id, opportunity_id, from_stage,
expected_version, status)` with **one** `INSERT … SELECT`. That is one consistent read, nothing streams
through Node, and no row locks are taken. The worker then loops over batches of 500. Each batch is **one
transaction**:

1. **Fence and heartbeat:** `UPDATE bulk_jobs SET locked_until = … WHERE id AND status='processing' AND
   attempt_count = token`.
2. Read the next 500 `pending` items in `opportunity_id` order.
3. Apply the guarded `UPDATE opportunities` and `INSERT` the transitions in one CTE.
4. Mark items `moved` / `skipped_conflict`.
5. Increment `moved_count` / `skipped_count`.

The **cursor is `status = 'pending'`**, served by the partial index `ix_items_pending`, which shrinks as the
job runs, so every batch read stays cheap. The cursor survives any crash because it *is* committed data. A
kill mid-batch rolls back all five steps together; the resume test SIGKILLs the worker between step 5 and
COMMIT and finds exactly three batches. Progress counters are written in the same transaction, so they can
never drift from the items. A `CHECK (moved + skipped <= total)` turns any counting bug into a loud failure.

## 3. Idempotency model

- **Key:** a server-side SHA-256 of the *canonical* request (`v`, workspace, filter, target), stored in
  `bulk_jobs.request_hash`. Canonicalisation fixes key order, lowercases UUIDs, normalises money to
  2-decimal strings without floats (`100` ≡ `"100.00"`), and converts dates to UTC ISO with milliseconds.
- **Guard:** the partial unique index `uq_active_request (workspace_id, request_hash) WHERE status IN
  ('queued','processing')`.
- **Insert-first:** the submit transaction inserts the job row *before* the snapshot, using `ON CONFLICT DO
  NOTHING`. A concurrent duplicate therefore blocks on the index until the first transaction commits, then
  sees the conflict and returns the existing job with **202 and `Idempotent-Replayed: true`, never 409**. A
  retry must get the same answer as the original, because the client cannot tell "my request failed" from
  "it already exists". If the first transaction rolls back (for example a 422), the waiter proceeds on its
  own and gets the same deterministic answer. Dedupe lives in Postgres, so it survives restarts.
- **Per item:** `PRIMARY KEY (job_id, opportunity_id)` on items and `uq_transition_job_opp` on transitions,
  so an opportunity is moved at most once per job.
- **Where a retry still slips through:** a retry that arrives *after* the job completed creates a new job.
  That job only touches rows that match at that moment, which is usually none, because they are now in the
  target stage. The fix is an optional client `Idempotency-Key` with a retention window.

## 4. Concurrency on a single opportunity

Every write bumps `opportunities.version`. A **manual move is unconditional**: it takes `SELECT … FOR UPDATE`,
updates, bumps the version and writes the transition. The **bulk move is guarded** by
`o.version = expected_version` from the snapshot. Under READ COMMITTED, a row that is being changed by a
manual move is re-evaluated after that lock is released, fails the predicate and is recorded as
`skipped_conflict`. There are two outcomes:

- **Manual first:** bulk skips the row and the user's stage stays.
- **Bulk first:** the manual move waits at most one batch commit and then applies on top, as the later intent.

The rule is that **fresh explicit intent beats stale filter intent**: a filter evaluated minutes ago must not
overwrite a decision a person just made. The same guard handles **overlapping jobs**, since the second job
skips what the first already moved, and **zombie workers**. The fencing token (`attempt_count`) in step 1
makes a worker whose lease was re-claimed write nothing. The job-row lock taken by that fence serialises a
zombie against the new owner. The race test fires concurrent manual moves during a run and asserts that no
bulk transition ever follows a manual one. The order is checked by transition identity, because `now()`
returns the transaction *start* time.

## 5. Snapshot vs live

The set is fixed at submission. Records that enter the filter later are **not** moved. Records changed after
the snapshot are **skipped**, not re-evaluated. In exchange the job has a stable `totalCount`, exact progress
(`remaining = total − moved − skipped`), and a deterministic resume: no re-query can return a different set
after a crash. The snapshot only reads, so building it in the request costs no locks. Its limit is size
(see §7).

## 6. Isolation

1. `uq_one_running_per_ws` allows **one running job per workspace**. It is enforced by the database, not by
   app logic, and holds under racing claimers.
2. `WORKER_CONCURRENCY` slots per process give a global cap of replicas × slots.
3. Separate processes and **separate pools**: the API pool (20) can never be drained by bulk work, and the
   worker pool is slots + 1.
4. 500-row batches hold row locks for milliseconds, so a manual move waits at most one batch.
5. `BATCH_PAUSE_MS` bounds each job's write rate.
6. `lock_timeout` (2 s) makes bulk back off with exponential retry instead of queueing behind interactive
   writers. `statement_timeout` (10 s) is shorter than the lease (30 s), so a batch never outlives its lease.
7. Every query is scoped by `workspace_id`; other workspaces' rows are a 404.

**Holes:** all workspaces share Postgres CPU, IO and WAL. Queued jobs are FIFO globally, so a small workspace
can wait behind several large ones. One job cannot use more than one worker.

**Deviation from the original claim SQL:** a *queued* job is blocked by any `processing` job of its workspace,
live or expired; a stalled job is blocked only by a live one. With the original predicate, an *older* queued
job would be picked ahead of a stalled job of the same workspace, hit `uq_one_running_per_ws` on every poll,
and the stalled job would never be resumed. `isolation.spec` covers this case.

## 7. What breaks at 10× (a 500K move on 20M rows)

1. **First to fail: the snapshot in the request transaction.** 500K inserted item rows in one statement
   would hit the request and statement timeouts, become a long transaction (holding back vacuum), and cause
   a WAL burst. Fix: create the job as `snapshotting` and build the snapshot **in the worker**, chunked by
   `id` ranges with a keyset cursor. Progress and idempotency stay the same.
2. **Single worker per job:** throughput is capped at one batch stream per job. Fix: split a job's items
   into ranges (for example by hash of `opportunity_id`) that several workers lease independently.
3. **Growth of `bulk_job_items` and `opportunity_transitions`:** partition by time or job, add retention, and
   drop finished jobs' items after N days.
4. **Index write amplification:** every move rewrites all three `ix_opp_*` entries on a 20M-row table, and
   stage is indexed so moves cannot be HOT updates. Benchmark-driven pacing and fewer or partial indexes
   come first; partitioning by workspace comes later.

## 8. With another week (ranked)

1. Chunked, worker-side snapshot (removes the first 10× failure).
2. Optional client `Idempotency-Key` (closes the after-completion retry gap).
3. Adaptive pacing driven by interactive p95 (back off when the API slows).
4. Round-robin fairness across workspaces instead of global FIFO.
5. Cancel endpoint (`cancelling` → the worker stops at the next fence).
6. `LISTEN/NOTIFY` for instant pickup, with polling kept for recovery.
7. Autoscaling workers on runnable-workspace count (KEDA PostgreSQL scaler / CloudWatch metric), with
   max replicas capped by the DB write budget. Scale-in is safe thanks to the lease, fencing and the pending
   cursor.
8. `GET /bulk-jobs/:id/items?status=skipped_conflict` so users can see what was skipped.
