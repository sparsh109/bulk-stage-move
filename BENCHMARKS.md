# Benchmarks

Three sets of raw outputs, all kept:

- **v3 (BullMQ dispatch)** — [`bench-results/20261223T062052Z/`](bench-results/20261223T062052Z/)
- **v2 (Express, Postgres polling, tag `v2-polling`)** — [`bench-results/20261221T193631Z/`](bench-results/20261221T193631Z/)
- **v1 (NestJS, snapshot inside the submit request)** — [`bench-results/20261221T081903Z/`](bench-results/20261221T081903Z/)

Every number below is copied from those files (`*.txt`, `*.json`, worker logs) or computed from them as stated.
All runs are single runs on one laptop, so read them as orders of magnitude, not SLAs. The v1 → v2 comparison
is in this file at tag `v2-polling`.

## Hardware and setup

From `scripts/bench/hardware.sh` ([hardware.txt](bench-results/20261223T062052Z/hardware.txt)); the same
machine for all three versions:

| | |
|---|---|
| Machine | Apple M1, 8 cores, 16 GiB RAM, macOS 26.5.1 |
| Runtime | Node v26.14.0; api and worker as **host processes** (the compose path is verified separately, see README) |
| Database | PostgreSQL **14.19** (Homebrew), same host, stock config: `shared_buffers=128MB`, `work_mem=4MB`, `max_wal_size=1GB`, `synchronous_commit=on`, `max_connections=100`. No settings were tuned. |
| Redis (v3) | Redis **7.2.5** (Homebrew), same host, logical DB 1, stock config |

The client, api, worker, Postgres and Redis all share the same 8 cores. Port 3100 was used because another
local service held port 3000.

**Sleep and power.** v3 ran on 2026-12-23 from 11:50 to 12:05 local time under `caffeinate`, on battery
(Low Power Mode off, display on). `pmset -g log` shows no sleep or wake event in that window. (v2's first kill
runs were discarded for overlapping a sleep; see this file at `v2-polling`.)

## Dataset and config

Full profile, `npm run seed -- --profile=full --reset` before each bulk run. The Large workspace has 500,000 rows;
`stage=qualified, status=open` is exactly 50,000 of them. There are also 5 small workspaces (2,000 … 5,000 rows).

- **50K request:** `{ filter: { stage: "qualified", status: "open" }, targetStage: "proposal_sent" }`.
- **"500K" request:** `{ filter: { createdFrom: "2000-01-01T00:00:00Z" }, targetStage: "on_hold" }`: the whole
  Large workspace minus its 15,000 `on_hold` rows, so **485,000 items**, with `MAX_BULK_SIZE=500000`.

All other values are defaults, in both versions: `BATCH_SIZE=500`, `BATCH_PAUSE_MS=50`,
`SNAPSHOT_CHUNK_SIZE=2000`, `WORKER_CONCURRENCY=4` (1 worker process), `LEASE_SECONDS=30`,
`BATCH_LOCK_TIMEOUT_MS=2000`, `BATCH_STATEMENT_TIMEOUT_MS=10000`, `API_DB_POOL_MAX=20`, `WORKER_DB_POOL_MAX=5`.
v2 only: `POLL_INTERVAL_MS=1000`. v3 only: `BULLMQ_LOCK_MS=30000`, `BULLMQ_STALLED_INTERVAL_MS=15000`,
`BLOCKED_RETRY_DELAY_MS=5000`, `LEASE_RECHECK_DELAY_MS=5000`, `SWEEP_INTERVAL_MS=30000`.

## 1. Bulk move of 50,000: v2 vs v3

From [bulk-run.json](bench-results/20261223T062052Z/bulk-run.json) and the step timings in
[worker.log](bench-results/20261223T062052Z/worker.log) (v2: the same files in its folder).

**Pickup latency** = job `createdAt` (the submit's commit, DB clock) → the worker's first committed step (the
first snapshot chunk). v3 reads it from the worker log (`bulk-run.ts --worker-log`). v2 had no such option; its
value is computed from its saved files the same way: its measured `queueWaitMs` (`createdAt` → `startedAt`) plus
claim → first chunk from its worker log (63 ms).

| Metric | v2 (polling) | v3 (BullMQ) |
|---|---:|---:|
| **Submit latency** | **103 ms** | **102 ms** |
| Claim wait (`createdAt` → `startedAt`) | 795 ms | **57 ms** |
| **Pickup latency** (`createdAt` → first committed step) | **858 ms** | **87 ms** |
| `createdAt` → first moved batch | 3,254 ms | 2,418 ms |
| Snapshot (first → last chunk; chunk p50 / p95) | 2.3 s (42 / 59 ms) | 2.2 s (42 / 49 ms) |
| Move phase (first → last batch; batch p50 / p95 / p99 / max) | 10.0 s (50 / 59 / 66 / 79 ms) | 10.5 s (53 / 67 / 70 / 96 ms) |
| Processing window (`startedAt` → `completedAt`) | 12.5 s | 12.9 s |
| **Total wall clock** (submit → `completed` observed, 500 ms polls) | **13.8 s** | **13.3 s** |
| Throughput over the processing window | 3,995 items/s | 3,883 items/s |
| Final | 50,000 moved · 0 skipped · 1 attempt | 50,000 moved · 0 skipped · 1 attempt · `verify-job.sql` 12/12 ([verify-50k.txt](bench-results/20261223T062052Z/verify-50k.txt)) |

The two v3 bulk runs during the load phases: 12.2 s and 11.6 s (4,301 and 4,483 items/s; v2: 12.7 s and 12.6 s).

## 2. Interactive latency during a 50K run

From [interactive-load.txt](bench-results/20261223T062052Z/interactive-load.txt). 10 virtual users, each
iteration = `GET /opportunities?stage=<random>&limit=50` + `PATCH /opportunities/:id/stage` on a random
opportunity. Baselines ran 30 s; phases 3 and 4 ran for the bulk job's duration. The bulk job always runs on
the **large** workspace.

| Phase (v3) | Requests | Errors | req/s | p50 ms | p95 ms | p99 ms | max ms |
|---|---:|---:|---:|---:|---:|---:|---:|
| 1 baseline · large ws | 130,404 | 0 | 4,347 | 2.1 | 3.9 | 6.6 | 99.7 |
| 2 baseline · small ws 2 | 141,416 | 0 | 4,714 | 2.0 | 3.5 | 4.8 | 27.7 |
| 3 **during bulk · large ws (same)** | 53,382 | 0 | 4,394 | 2.1 | 3.9 | 5.7 | 32.8 |
| 4 **during bulk · small ws 2 (different)** | 52,667 | 0 | 4,528 | 2.1 | 3.6 | 5.1 | 33.6 |

p50 / p95 / p99 (ms), v2 → v3:

| Phase | v2 | v3 |
|---|---|---|
| baseline · large | 2.0 / 3.5 / 4.9 | 2.1 / 3.9 / 6.6 |
| during bulk · same ws | 2.1 / 4.4 / 6.8 | 2.1 / 3.9 / 5.7 |
| during bulk · other ws | 2.1 / 3.9 / 5.7 | 2.1 / 3.6 / 5.1 |

In phase 3 the job reported 49,561 moved and 372 `skipped_conflict` (v2: 49,555 and 361): users' manual moves
during the run, handled by the snapshot semantics and the version guard as in v2. No request errored.

## 3. Kill and resume: the recovery timeline

`kill-resume.sh --local` starts its own worker, waits for the kill point, `kill -9`s it, and records each event
against the kill: the DB lease expiry (`locked_until`), `stalled` seen by the API, BullMQ moving the message
back (`scripts/bench/queue-watch.ts`, 50 ms polls), the resume (attempt 2) and completion. By default it restarts
the worker once the API shows `stalled`, as in v2; `--restart=immediate` restarts it right away, which is also
what a surviving second worker would do. From [kill-resume-snapshot.txt](bench-results/20261223T062052Z/kill-resume-snapshot.txt),
[kill-resume.txt](bench-results/20261223T062052Z/kill-resume.txt) and
[kill-resume-immediate.txt](bench-results/20261223T062052Z/kill-resume-immediate.txt):

| ms after the kill | Kill during snapshot | Kill during moves | Kill during moves, immediate restart | v2 (moves) |
|---|---:|---:|---:|---:|
| Killed at | `snapshottedCount` 24,000 | `movedCount` 30,500 | `movedCount` 30,500 | `movedCount` 31,000 |
| Worker restarted | 30,329 | 30,394 | 154 | 30,300 |
| DB lease expired | 29,836 | 29,881 | 29,825 | not recorded |
| `stalled` seen by the API | 30,284 | 30,346 | 30,484 | "down +27 s" sample |
| BullMQ redelivered the message | 45,516 | 45,627 | 30,324 | n/a |
| **Resumed (attempt 2)** | **45,991** | **46,417** | **31,112** | **31,100** |
| Completed | 56,446 | 49,334 | 34,497 | 43.3 s total wall clock |
| Work per attempt (worker log) | snapshot 24,000 + 26,000; 50,000 moved by attempt 2 | 30,500 + 19,500 moved | 30,500 + 19,500 moved | 31,000 + 19,000 moved |
| `verify-job.sql` | 12/12 | 12/12 | 12/12 | 12/12 |

No resume redid any work. **What sets the resume time:** a message is redelivered only when a *running*
worker's stalled check finds its lock gone, and BullMQ needs two checks: one marks the active message, and the
next one, `BULLMQ_STALLED_INTERVAL_MS` (15 s) later, moves it back if the lock has expired. A worker that was
already running when the lock expired (immediate restart, or a second worker) redelivers right after the 30 s
lock: **31.1 s, the same as v2**. A worker that only starts after the lock expired needs its own two checks, so
resume comes 15 s after its start: **46 s, 15 s slower than v2** in that scenario. Graceful shutdown avoids
both waits by handing the message back (README, *Quick start*: 222 ms in compose).

## 4. A 500K move (485,000 items, `MAX_BULK_SIZE=500000`)

From [bulk-500k.txt](bench-results/20261223T062052Z/bulk-500k.txt), `bulk-500k.json`,
[worker-500k.log](bench-results/20261223T062052Z/worker-500k.log) and
[verify-500k.txt](bench-results/20261223T062052Z/verify-500k.txt).

| Metric | v2 | v3 |
|---|---:|---:|
| **Submit latency** | **161 ms** | **157 ms** |
| Claim wait / pickup latency (first committed step) | 437 / 507 ms | **119 / 145 ms** |
| Snapshot (243 chunks, first → last; chunk p50 / p95 / max) | 23.1 s (44 / 53 / 95 ms) | 23.1 s (44 / 51 / 57 ms) |
| Move phase (970 batches, first → last; batch p50 / p95 / p99 / max) | 106.4 s (53 / 86 / 124 / 373 ms) | 105.4 s (52 / 87 / 111 / 440 ms) |
| **Total wall clock** | **130.9 s** | **129.5 s** |
| Throughput over the processing window | 3,730 items/s | 3,759 items/s |
| Final | 485,000 moved · 0 skipped · 1 attempt · 12/12 | 485,000 moved · 0 skipped · 1 attempt · 12/12 |

**Interactive latency during the 485K move** ([interactive-load-500k.txt](bench-results/20261223T062052Z/interactive-load-500k.txt)):

| Phase (v3) | Requests | Errors | req/s | p50 ms | p95 ms | p99 ms | max ms | bulk job |
|---|---:|---:|---:|---:|---:|---:|---:|---|
| 3 during 485K · large ws (same) | 479,257 | 0 | 4,042 | 2.1 | 4.3 | 8.0 | 576.8 | 118.6 s; 480,151 moved, 4,621 skipped |
| 4 during 485K · small ws 2 (different) | 525,248 | 0 | 4,134 | 2.3 | 4.0 | 5.5 | 46.5 | 127.1 s; 485,000 moved |

v2 for the same phases: p50 / p95 / p99 / max 2.0 / 3.7 / 5.3 / 190.4 ms (same ws) and 2.1 / 3.6 / 5.1 /
61.4 ms (other ws). The v3 same-workspace tail is higher (p99 8.0 ms, one request at 577 ms). These are single
runs and the cause was not investigated; dispatch is not on that path (it adds one Redis call per *submit*,
and the load test submits nothing).

## Method

```bash
npm run build && npm run seed -- --profile=full --reset
bash scripts/bench/hardware.sh                                         > $OUT/hardware.txt
PORT=3100 node api/dist/bootstrap.js >> $OUT/api.log & node worker/dist/bootstrap.js >> $OUT/worker.log &
npm run bench:bulk -- --api=http://localhost:3100 --out=$OUT --worker-log=$OUT/worker.log > $OUT/bulk-run.txt
npm run bench:load -- --api=http://localhost:3100 --profile=full --vus=10 --duration=30 --out=$OUT \
                                                                       > $OUT/interactive-load.txt
# stop the worker; re-seed before each:
API_URL=http://localhost:3100 bash scripts/bench/kill-resume.sh --local --kill-phase=snapshot --kill-at=20000 --out=$OUT
API_URL=http://localhost:3100 bash scripts/bench/kill-resume.sh --local --kill-phase=move --kill-at=30000 --out=$OUT
API_URL=http://localhost:3100 bash scripts/bench/kill-resume.sh --local --kill-phase=move --kill-at=30000 \
  --restart=immediate --out=$OUT
# restart api and worker with MAX_BULK_SIZE=500000, re-seed, then:
F='{"createdFrom":"2000-01-01T00:00:00Z"}'
npm run bench:bulk -- --api=http://localhost:3100 --filter="$F" --target=on_hold --name=bulk-500k --out=$OUT \
  --worker-log=$OUT/worker-500k.log                                    > $OUT/bulk-500k.txt
npm run bench:load -- --api=http://localhost:3100 --profile=full --vus=10 --duration=900 --phases=3,4 \
  --filter="$F" --target=on_hold --name=interactive-load-500k --out=$OUT > $OUT/interactive-load-500k.txt
```

`api.log` is filtered for the repo: the api logs one `info` line per request, 1,383,493 lines in these runs.
Those were removed; the first line of the file records the count. No `warn` or `error` line was logged.

## Observations

- **Pickup is now immediate.** `createdAt` → first committed step fell from 858 ms to 87 ms at 50K (507 →
  145 ms at 485K): an idle worker is blocked on Redis instead of sleeping between polls.
- **Everything after pickup is unchanged.** Snapshot, move phase, batch times and throughput match v2 within
  run-to-run noise. Dispatch changes *when* a job starts, not how it runs. Submit latency is unchanged
  (102–103 ms): the message is added after the commit.
- **Crash recovery is as fast as v2 when a worker is running, 15 s slower when one has to start** (§3).
  Lowering `BULLMQ_STALLED_INTERVAL_MS` shortens the second case, at the cost of more frequent Redis checks.
- **Interactive latency stays flat during 50K runs** (p95 within 0.5 ms of the baselines, zero errors). During
  the 485K run the same-workspace tail was higher than in v2 (above).
- Caveat: everything runs on one machine (load generator, api, worker, Postgres, Redis), on Postgres 14 instead
  of 16, on battery. Absolute numbers will differ on dedicated hardware; the comparisons are the point.
