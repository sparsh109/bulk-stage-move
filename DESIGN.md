# Design — Bulk Stage Move

## 1. Overview

```
Client ──HTTP──▶ api (Express 5) ──── commit ───▶ PostgreSQL (owns jobs: state, claim, lease,
                     │                              ▲          fencing token, cursors, counters)
                     └─ after commit: add ─▶ Redis / BullMQ (message id = job id: "may be runnable")
                                                    │          ▲
                                         deliver ◀──┘          │ leader sweep re-dispatches claimable jobs
worker (plain Node, BullMQ concurrency = slots) ── claim by id, then fenced snapshot chunks and 500-row batches
```

`api` and `worker` are separate processes with **separate connection pools** (layout: README).

**The rule: Postgres owns, Redis dispatches.** A BullMQ message carries only `{bulkJobId, workspaceId}`. Whether
a job may run, who owns it and how far it got are decided in Postgres, so a duplicate, late or lost message can
cost a query or a delay, never a wrong write. **Why BullMQ now:** in v2 every idle slot polled Postgres once a
second. With a queue, idle workers block on Redis, pickup is immediate (54 ms submit → start in compose, against
up to 1 s), the DB load no longer grows with the number of idle workers, and BullMQ's `concurrency` is the
backpressure. The price is a second component and a DB/queue dual write, which §3 closes without an outbox.

## 2. Chunking and the cursors

Submit is **O(1) in the job size**: one transaction inserts the job row (`snapshot_cutoff = now()`), runs a
bounded count (`LIMIT cap + 1`: over the cap → rollback and 422; zero → the job completes immediately) and
stores `matched_at_submit`. A claimed job then runs two phases, each a loop of **one-transaction steps** that
start with the same fence:

1. **Fence and heartbeat:** `UPDATE bulk_jobs SET locked_until = … WHERE id AND status='processing' AND
   attempt_count = token`. Zero rows → lease lost → roll back and stop.
2. **Snapshot chunk:** the next 2,000 matching ids after `snapshot_cursor` (keyset, `created_at <= cutoff`) are
   inserted as items with their current `stage` and `version`; the cursor and `total_count` advance.
3. **Move batch:** the next 500 `pending` items get the guarded `UPDATE opportunities` and their transitions in
   one CTE, are marked `moved` / `skipped_conflict`, and the counters move.

Both cursors are committed data: `snapshot_cursor` and `status = 'pending'`. **The indexes that make chunking
cheap:** the snapshot reads `id > cursor ORDER BY id LIMIT 2000`, an index range that starts where the last
chunk ended. With a stage filter (the usual case) that range is on `ix_opp_ws_stage (workspace_id, stage, id)`;
without one, on `ix_opp_ws_id (workspace_id, id)` (8 ms and 6–23 ms per chunk on 500K rows, `EXPLAIN ANALYZE`).
The move phase reads `ix_items_pending (job_id, opportunity_id) WHERE status = 'pending'`, which shrinks as
items finish, so the next batch is always a short index read (0.7 ms). No OFFSET anywhere. A kill mid-step
rolls the step back; the resume tests SIGKILL inside chunk 3 and batch 4 and find exactly 2 chunks / 3 batches.
Counters change in the same transaction as the items, and `CHECK (moved + skipped <= total)` makes drift loud.

## 3. Dispatch

**After commit.** The API adds the message only once the job row is committed (a message for an uncommitted job
would be dropped as unknown), with `jobId = bulk_job_id`, so a second add for a live message is a no-op. A replay
dispatches again: a no-op while the message exists, and it heals a lost message without waiting for the sweep
(`dispatch.spec`). If Redis is down or slow (1 s timeout) the API logs a warning and still answers 202.

**The processor** claims the delivered job **by id** with the same predicate, lease and fencing token increment
as v2 (`FOR UPDATE SKIP LOCKED`; `uq_one_running_per_ws` still rejects a second running job). The outcome
decides the message:

| Claim result | Message |
|---|---|
| unknown job, terminal, invalid payload | dropped (logged) |
| workspace already runs a job | delayed `BLOCKED_RETRY_DELAY_MS` (5 s); holds no slot meanwhile |
| DB lease still live (another owner) | delayed `LEASE_RECHECK_DELAY_MS` (5 s) |
| `MAX_ATTEMPTS` reached | job `failed`, message dropped |
| claimed | snapshot + moves run inside the processor; the message stays *active* until the job ends |
| shutdown mid-job | lease released, message delayed 0 → another worker resumes at once |
| error | lease released, delayed `min(1 s·2^(n−1), 60 s)` |

Delays use `moveToDelayed` + `DelayedError`, which re-queue without spending a BullMQ attempt: the only retry cap
is `attempt_count` in Postgres.

**The sweep heals every gap between the two stores.** One worker at a time (the holder of a Postgres advisory
lock, kept on a dedicated session between rounds) lists claimable jobs every 30 s and at start: reclaims first,
then the least-recently-served workspace, then age, at most 500. It re-adds each; existing messages make it a
no-op. That covers a crash between commit and add, Redis being down at submit, Redis data loss, and a message
BullMQ dropped after `BULLMQ_MAX_STALLED` redeliveries. Delivery is therefore **at least once**, and every
delivery funnels into the same Postgres claim, so duplicates are harmless.

**Crash timeline.** A SIGKILLed worker stops renewing two things: the DB lease (30 s) and the BullMQ lock (30 s).
A *running* worker's stalled checks (every 15 s; the first marks the message, the next moves it back once the
lock is gone) redeliver it; the processor finds the lease expired and re-claims with token + 1. Measured: 31 s
from kill to resume when a worker was already running (polling: 31 s), 46 s when the only worker started after
the lock expired, because it needs its own two checks (BENCHMARKS.md §3). If the message comes back while the lease is still live, it
is re-checked 5 s later, never run twice. A zombie that wakes up after a re-claim fails its fence and writes
nothing.

## 4. Idempotency model

- **Key:** a server-side SHA-256 of the *canonical* request (`v`, workspace, filter, target): fixed key order,
  lowercased UUIDs, money without floats, dates as UTC ISO.
- **Guard:** the partial unique index `uq_active_request (workspace_id, request_hash) WHERE status IN
  ('queued','processing')`. The row is inserted *before* the count with `ON CONFLICT DO NOTHING`; a concurrent
  duplicate waits for the first transaction and gets **202 + `Idempotent-Replayed: true`, never 409**, because
  a client cannot tell "my request failed" from "it already exists".
- **Per item:** `PRIMARY KEY (job_id, opportunity_id)` on items and `uq_transition_job_opp` on transitions: an
  opportunity moves at most once per job, and a replayed chunk inserts nothing.
- **Gap:** a retry *after* completion creates a new job (it touches only rows matching then, usually none). The
  fix is an optional client `Idempotency-Key`.

## 5. Concurrency on a single opportunity

Every write bumps `opportunities.version`. A **manual move is unconditional** (`SELECT … FOR UPDATE`, update,
transition). The **bulk move is guarded** by `o.version = expected_version` captured at snapshot time; under
READ COMMITTED a row changed by a manual move is re-evaluated after its lock is released, fails the predicate
and becomes `skipped_conflict`. Manual first → bulk skips; bulk first → the manual move waits at most one batch
and applies on top. **Fresh explicit intent beats stale filter intent.** The same guard handles overlapping
jobs, and the fencing token handles zombie workers.

## 6. Snapshot vs live, isolation and fairness

A job moves the opportunities that **existed at submission and match the filter when their chunk is read**.
Later rows never move; rows edited after their chunk are protected by the version guard. If rows moved *into*
the filter after submit, the snapshot stops at `MAX_BULK_SIZE` and records `snapshot truncated at cap`.
"Existed at submission" is implemented as `created_at <= snapshot_cutoff`, and both are transaction *start*
times (`now()`). So a row whose inserting transaction began before the submit and committed after it is
included, although the submit could not see it. Through the API an insert is one autocommit statement, so the
window is that statement's duration; a long importing transaction would widen it.

**Isolation:** one running job per workspace (`uq_one_running_per_ws`); slots = replicas ×
`WORKER_CONCURRENCY`; separate pools; millisecond row locks per batch, pacing, `lock_timeout` 2 s so bulk backs
off instead of queueing behind users, `statement_timeout` 10 s < lease 30 s; every query scoped by workspace.

**The hole it still leaves:** all workspaces share one Postgres and one pool of worker slots. The cap is one
running job *per workspace*, not a budget for the database: six workspaces running jobs are six paced batch
streams on the same CPU, disk and WAL, and other workspaces are protected only by pacing and the database's
headroom, not by a hard limit. Measured on one laptop, a 50K job left other-workspace p95 within 0.5 ms of
baseline, but during the 485K move the same-workspace tail rose (p99 8.0 ms, one request at 577 ms;
BENCHMARKS.md). Worker slots are shared too: when every slot is busy with long jobs, a new workspace's job
waits (`queued`) until one ends. A DB-wide write budget (token bucket) and per-tenant slot quotas would close it.

**Fairness under BullMQ.** Delivery is roughly FIFO, so claim order is no longer chosen by a query. What keeps
it fair is that a blocked message **does not hold a slot**: it costs one claim query and is delayed 5 s, so a
workspace that queued ten jobs cannot starve one that queued one (`processor.spec`). The least-recently-served
order survives in the sweep. The **liveness rule** from v2 stays in the shared claim predicate: a queued job is
blocked by any `processing` job of its workspace, a stalled one only by a live one, so a stalled job can always
be resumed.

**Trade-offs.** (1) Back-to-back jobs of one workspace start up to 5 s after the previous one ends (polling:
≤ 1 s); promoting the next delayed message on completion would remove the wait. (2) A burst of blocked messages
costs one indexed query per message per 5 s. (3) Fairness is per claim, not per row: a running job keeps its
slot until done, with no preemption.

**Graceful shutdown:** the API answers new requests with 503, drains, closes the queue and the pool. The worker
lets the current step commit, releases the lease and hands the message back, so another worker resumes at once.

## 7. What breaks at 10× (a 500K move on 20M rows)

1. **One worker per job.** Throughput is one batch stream per job (a 485K move: BENCHMARKS.md). Fix:
   **partitioned fan-out**: split a job's items into ranges (by hash of `opportunity_id`), one message and one
   fenced lease per range, so several workers share one job; the queue makes the fan-out cheap.
2. **Growth of `bulk_job_items` and `opportunity_transitions`:** partition by time or job, add retention.
3. **Index write amplification:** every move rewrites all `ix_opp_*` entries and cannot be a HOT update.
   Benchmark-driven pacing and fewer or partial indexes first; partitioning later.
4. **Blocked-message churn:** with thousands of queued jobs in few workspaces, per-workspace groups (BullMQ Pro)
   or one queue per workspace shard would replace the 5 s re-check.

## 8. With another week (ranked)

1. Partitioned fan-out within a job (§7.1).
2. Promote a workspace's next job on completion instead of the 5 s re-check.
3. Optional client `Idempotency-Key`.
4. Adaptive pacing driven by interactive p95.
5. Cancel endpoint (`cancelling` → the worker stops at the next fence).
6. Autoscaling workers on queue depth, capped by the DB write budget (scale-in is safe: lease release,
   hand-back, fencing).
7. `GET /bulk-jobs/:id/items?status=skipped_conflict`.

---

## Appendix A. Beyond 10×: 1M organisations

- **Tenant cells.** Each cell is its own Postgres + Redis + API + workers; a thin workspace→cell router sends
  each request to its cell. The whole design runs unchanged inside a cell.
- **Partitioned fan-out** within a job (§7.1) and **partitioning + retention** for transitions and items.
- **Events:** stage changes written to an outbox table in the same transaction, relayed to Kafka.
- **PgBouncer** (transaction mode) per cell; per-plan limits on job size, concurrent jobs and pacing.

## Appendix B. The polling version (v2, tag `v2-polling`)

v2 used `bulk_jobs` as the queue: each idle slot ran the claim query (fair order, `SKIP LOCKED`) once a second.
It had no second component and no dual write, and recovery was the same query finding expired leases. It was
replaced for immediate pickup and for DB load that does not grow with idle workers; the claim predicate, the
lease, fencing, cursors and every correctness test carried over (docs/test-parity.md).
