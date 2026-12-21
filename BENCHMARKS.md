# Benchmarks

Two sets of raw outputs, both kept:

- **v2 (Express, worker-side snapshot)** — [`bench-results/20261221T193631Z/`](bench-results/20261221T193631Z/)
- **v1 (NestJS, snapshot inside the submit request)** — [`bench-results/20261221T081903Z/`](bench-results/20261221T081903Z/)

Every number below is copied from those files (`*.txt`, `*.json`, worker logs). All runs are single runs on
one laptop, so read them as orders of magnitude, not SLAs.

## Hardware and setup

From `scripts/bench/hardware.sh` ([hardware.txt](bench-results/20261221T193631Z/hardware.txt)); identical
for v1 and v2:

| | |
|---|---|
| Machine | Apple M1, 8 cores, 16 GiB RAM, macOS 26.5.1 |
| Runtime | Node v26.14.0; api and worker as **host processes** (the compose path is verified separately, see README) |
| Database | PostgreSQL **14.19** (Homebrew), same host, stock config: `shared_buffers=128MB`, `work_mem=4MB`, `max_wal_size=1GB`, `synchronous_commit=on`, `max_connections=100`. No settings were tuned. |

The client, api, worker and Postgres all share the same 8 cores. Port 3100 was used because another local
service held port 3000.

**Discarded runs.** The first v2 kill-and-resume runs overlapped a system sleep (the laptop idle-slept on
battery), which made their timings meaningless. They were deleted and re-run at 03:06–03:08 local time under
`caffeinate`. `pmset -g log` shows no sleep or wake event between the start of those re-runs and the end of
the last benchmark (03:14). The 50K bulk and interactive-load runs (01:06–01:09) finished before the sleep.

## Dataset and config

Full profile: `npm run seed -- --profile=full --reset` took 11.3 s ([seed.txt](bench-results/20261221T193631Z/seed.txt)).
The Large workspace has 500,000 rows; `stage=qualified, status=open` is exactly 50,000 of them. There are also
5 small workspaces (2,000 … 5,000 rows). The DB is re-seeded before each bulk run.

- **50K request:** `{ filter: { stage: "qualified", status: "open" }, targetStage: "proposal_sent" }`.
- **"500K" request:** `{ filter: { createdFrom: "2000-01-01T00:00:00Z" }, targetStage: "on_hold" }`. That is
  the whole Large workspace minus its 15,000 `on_hold` rows (already in the target stage), so **485,000 items**.
  The api and worker ran with `MAX_BULK_SIZE=500000`.

All other values are defaults: `BATCH_SIZE=500`, `BATCH_PAUSE_MS=50`, `SNAPSHOT_CHUNK_SIZE=2000` (v2),
`WORKER_CONCURRENCY=4` (1 worker process), `LEASE_SECONDS=30`, `POLL_INTERVAL_MS=1000`,
`BATCH_LOCK_TIMEOUT_MS=2000`, `BATCH_STATEMENT_TIMEOUT_MS=10000`, `API_DB_POOL_MAX=20`, `WORKER_DB_POOL_MAX=5`.

## 1. Bulk move of 50,000: v1 vs v2

From [bulk-run.json](bench-results/20261221T193631Z/bulk-run.json) and the step timings in
[worker.log](bench-results/20261221T193631Z/worker.log) (v1: [bulk-run.json](bench-results/20261221T081903Z/bulk-run.json)):

| Metric | v1 (NestJS) | v2 (Express) |
|---|---:|---:|
| **Submit latency** | **538 ms** (incl. 50K-row snapshot insert) | **103 ms** (job insert + bounded count, no items) |
| Queue wait (created → claimed; worker polls every 1 s) | 992 ms | 795 ms |
| Snapshot | inside the request | in the worker: 25 chunks of 2,000, 2.3 s first → last chunk (chunk p50 42 ms) |
| Time to first moved item (client poll every 500 ms) | 1,556 ms | 3,672 ms (moves start after the snapshot) |
| Move phase (first → last batch) | 10.0 s | 10.0 s |
| Processing window (`startedAt` → `completedAt`) | 10.0 s | 12.5 s (snapshot + moves) |
| **Total wall clock** (submit → `completed` observed) | **11.2 s** | **13.8 s** |
| Throughput over the processing window | 5,000 items/s | 3,995 items/s (≈ 5,000 items/s in the move phase) |
| Batch transaction time p50 / p95 / p99 / max | 46 / 66 / 84 / 173 ms | 50 / 59 / 66 / 79 ms |
| Final counts | 50,000 moved · 0 skipped | 50,000 moved · 0 skipped · `verify-job.sql` 12/12 ([verify-50k.txt](bench-results/20261221T193631Z/verify-50k.txt)) |

The two v2 bulk runs during the load phases match: 12.7 s and 12.6 s wall clock (4,185 and 4,278 items/s).

## 2. Interactive latency during a 50K run

From [interactive-load.txt](bench-results/20261221T193631Z/interactive-load.txt) and `interactive-load.json`.
10 virtual users, each iteration = `GET /opportunities?stage=<random>&limit=50` + `PATCH
/opportunities/:id/stage` on a random opportunity. Baselines ran 30 s; phases 3 and 4 ran for the bulk job's
duration (12.7 s, 12.6 s). The bulk job always runs on the **large** workspace.

| Phase (v2) | Requests | Errors | req/s | p50 ms | p95 ms | p99 ms | max ms |
|---|---:|---:|---:|---:|---:|---:|---:|
| 1 baseline · large ws | 139,643 | 0 | 4,655 | 2.0 | 3.5 | 4.9 | 51.4 |
| 2 baseline · small ws 2 | 140,612 | 0 | 4,687 | 2.0 | 3.5 | 5.0 | 27.1 |
| 3 **during bulk · large ws (same)** | 53,923 | 0 | 4,241 | 2.1 | 4.4 | 6.8 | 66.9 |
| 4 **during bulk · small ws 2 (different)** | 54,758 | 0 | 4,337 | 2.1 | 3.9 | 5.7 | 58.1 |

p50 / p95 / p99 (ms), v1 → v2:

| Phase | v1 | v2 |
|---|---|---|
| baseline · large | 1.9 / 3.3 / 4.3 | 2.0 / 3.5 / 4.9 |
| during bulk · same ws | 1.9 / 3.3 / 4.2 | 2.1 / 4.4 / 6.8 |
| during bulk · other ws | 2.2 / 4.0 / 5.7 | 2.1 / 3.9 / 5.7 |

By operation in v2 (p50 / p95 / p99, ms): list 1.4 / 2.3 / 3.7 at baseline and 1.5 / 2.6 / 4.5 during bulk in the
same workspace; manual move 2.7 / 3.9 / 5.5 at baseline and 2.9 / 5.3 / 7.8 during bulk in the same workspace.

**New snapshot semantics, visible in phase 3:** the job reported `totalCount` **49,916** (49,555 moved ·
361 `skipped_conflict`). 84 rows that users moved out of `qualified` *before* their chunk was read were never
snapshotted; 361 moved *after* their chunk was read were skipped by the version guard. No request errored.

## 3. Kill and resume (v2: once per phase)

`kill-resume.sh --local` starts its own worker and kills it with `kill -9`; after the kill it polls until the job
shows `stalled`, then restarts the worker. From [kill-resume-snapshot.txt](bench-results/20261221T193631Z/kill-resume-snapshot.txt)
and [kill-resume.txt](bench-results/20261221T193631Z/kill-resume.txt):

| Metric | Kill during snapshot | Kill during moves | v1 (moves) |
|---|---:|---:|---:|
| Killed at | +2.2 s, `snapshottedCount` 24,000 | +8.9 s, `movedCount` 31,000 | +6.9 s, `movedCount` 30,500 |
| Health while down | `running` until the lease expired, then **`stalled`** (seen at +27 s) | same | `stalled` not sampled |
| Worker downtime (kill → restart) | 30.2 s | 30.3 s | 5.6 s |
| Restart → re-claimed (attempt 2) | 0.8 s | 0.8 s | 24.9 s |
| Kill → resumed | 31.0 s | 31.1 s | 30.6 s |
| Total wall clock | 43.7 s | 43.3 s | 40.9 s |
| Work done per attempt (worker log) | snapshot 24,000 + 26,000 rows; 50,000 moved by attempt 2 | 31,000 + 19,000 moved | — |
| `verify-job.sql` | 12/12 | 12/12 | 12/12 |

Neither resume redid any work: the snapshot continued from `snapshot_cursor` and the moves from the `pending`
items. Kill → resume is still about one lease (30 s) in both versions; the script now waits out the lease
*before* restarting, so the restarted worker re-claims within one poll.

## 4. A 500K move (485,000 items, `MAX_BULK_SIZE=500000`)

From [bulk-500k.txt](bench-results/20261221T193631Z/bulk-500k.txt), `bulk-500k.json`,
[worker-500k.log](bench-results/20261221T193631Z/worker-500k.log) and
[verify-500k.txt](bench-results/20261221T193631Z/verify-500k.txt). v1 could not run this: its submit would
have inserted 485,000 items inside the HTTP request.

| Metric | Value |
|---|---:|
| **Submit latency** | **161 ms** |
| Queue wait | 437 ms |
| Snapshot | 243 chunks, 23.1 s first → last chunk (chunk p50 / p95 / max 44 / 53 / 95 ms) |
| Move phase | 970 batches, 106.4 s first → last batch (batch p50 / p95 / p99 / max 53 / 86 / 124 / 373 ms) |
| **Total wall clock** | **130.9 s** |
| Throughput over the processing window | 3,730 items/s |
| Final | 485,000 moved · 0 skipped · 1 attempt · `verify-job.sql` 12/12 |

**Interactive latency during the 500K move** ([interactive-load-500k.txt](bench-results/20261221T193631Z/interactive-load-500k.txt)):

| Phase | Requests | Errors | req/s | p50 ms | p95 ms | p99 ms | max ms | bulk job |
|---|---:|---:|---:|---:|---:|---:|---:|---|
| 3 during 500K · large ws (same) | 504,703 | 0 | 4,507 | 2.0 | 3.7 | 5.3 | 190.4 | 112.0 s; 484,727 total, 480,150 moved, 4,577 skipped |
| 4 during 500K · small ws 2 (different) | 466,989 | 0 | 4,560 | 2.1 | 3.6 | 5.1 | 61.4 | 102.4 s; 485,000 moved |

The same 485K job therefore ran three times, in 130.9 s (alone), 112.0 s and 102.4 s (under load). These are
single runs and the cause of the spread was not investigated.

## Method

```bash
npm run build && npm run seed -- --profile=full --reset
bash scripts/bench/hardware.sh                                         > $OUT/hardware.txt
PORT=3100 node api/dist/bootstrap.js & node worker/dist/bootstrap.js &
npm run bench:bulk -- --api=http://localhost:3100 --out=$OUT            > $OUT/bulk-run.txt
npm run bench:load -- --api=http://localhost:3100 --profile=full --vus=10 --duration=30 --out=$OUT \
                                                                       > $OUT/interactive-load.txt
# stop the worker; re-seed before each:
API_URL=http://localhost:3100 bash scripts/bench/kill-resume.sh --local --kill-phase=snapshot --kill-at=20000 --out=$OUT
API_URL=http://localhost:3100 bash scripts/bench/kill-resume.sh --local --kill-phase=move --kill-at=30000 --out=$OUT
# restart api and worker with MAX_BULK_SIZE=500000, re-seed, then:
F='{"createdFrom":"2000-01-01T00:00:00Z"}'
npm run bench:bulk -- --api=http://localhost:3100 --filter="$F" --target=on_hold --name=bulk-500k --out=$OUT \
                                                                       > $OUT/bulk-500k.txt
npm run bench:load -- --api=http://localhost:3100 --profile=full --vus=10 --duration=900 --phases=3,4 \
  --filter="$F" --target=on_hold --name=interactive-load-500k --out=$OUT > $OUT/interactive-load-500k.txt
```

`api.log` is filtered for the repo: the api logs one `info` line per request, 1,361,739 lines (350 MB) in these
runs. Those were removed; the first line of the file records the count. No `warn` or `error` line was logged.

## Observations

- **Submit no longer scales with the job.** 538 ms → 103 ms at 50K, and 161 ms at 485K. The submit only inserts
  the job row and runs a count bounded at `MAX_BULK_SIZE + 1`.
- **The snapshot moved, it did not disappear.** It now costs the worker about 2.3 s per 50K (23 s per 485K) in
  2,000-row fenced transactions instead of one 538 ms statement in the request. Wall clock for 50K rose 11.2 →
  13.8 s, and the first moved item appears later. In exchange the request is cheap, the snapshot is resumable
  (after the kill it continued past the first 24,000 rows instead of starting over), and a 485K job works at all.
- **Pacing still dominates the move phase.** A 500-item batch commits in ~50 ms, then the worker sleeps 50 ms;
  the move phase is ~5,000 items/s at 50K in both versions. The 485K move phase took 83–106 s across three runs.
- **Interactive latency stays flat.** During the 50K run p95 rose 3.5 → 4.4 ms in the same workspace and stayed
  at 3.9 ms in the other one. During the 485K run p50/p95/p99 were within 0.4 ms of the baselines across
  ~970K requests with zero errors; the worst single request was 190 ms, in the same workspace.
- **Resume time is the lease** (~31 s from kill to resume). Graceful SIGTERM avoids it by releasing the lease.
- Caveat: everything runs on one machine (load generator, api, worker, DB), on Postgres 14 instead of 16.
  Absolute numbers will differ on dedicated hardware; the relative comparisons are the point.
