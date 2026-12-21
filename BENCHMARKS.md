# Benchmarks

Every number below is copied from the raw outputs in
[`bench-results/20261221T081903Z/`](bench-results/20261221T081903Z/) (`*.txt`, `*.json`, worker logs).
All runs are single runs on one laptop, so read them as orders of magnitude, not SLAs.

## Hardware

From `scripts/bench/hardware.sh` ([hardware.txt](bench-results/20261221T081903Z/hardware.txt)):

| | |
|---|---|
| Machine | Apple M1, 8 cores, 16 GiB RAM, macOS 26.5.1 |
| Runtime | Node v26.14.0; api and worker as **host processes** (Docker was not installed when these benchmarks ran; the compose path has since been verified, see README) |
| Database | PostgreSQL **14.19** (Homebrew), same host, stock config: `shared_buffers=128MB`, `work_mem=4MB`, `max_wal_size=1GB`, `synchronous_commit=on`, `max_connections=100`. No settings were tuned. |

The client, api, worker and Postgres all share the same 8 cores.

## Dataset

Full profile: `npm run seed -- --profile=full --reset` took 9.4 s
([seed.txt](bench-results/20261221T081903Z/seed.txt)).

| Large workspace (500,000) | rows | | | rows |
|---|---:|---|---|---:|
| new_lead | 90,000 | | proposal_sent | 45,000 |
| contacted | 70,000 | | negotiation | 30,000 |
| **qualified** (all `open`) | **50,000** | | contract_sent | 20,000 |
| demo_scheduled | 40,000 | | verbal_commit | 15,000 |
| needs_analysis | 35,000 | | closed_won | 40,000 |
| closed_lost | 50,000 | | on_hold | 15,000 |

There are also 5 small workspaces with 2,000 / 2,500 / 3,000 / 4,000 / 5,000 rows. The bulk request is
always `{ filter: { stage: "qualified", status: "open" }, targetStage: "proposal_sent" }`, which is
exactly 50,000 items. The DB is re-seeded before each bulk run.

## Config

All values are defaults: `BATCH_SIZE=500`, `BATCH_PAUSE_MS=50`, `WORKER_CONCURRENCY=4` (1 worker process),
`LEASE_SECONDS=30`, `POLL_INTERVAL_MS=1000`, `BATCH_LOCK_TIMEOUT_MS=2000`,
`BATCH_STATEMENT_TIMEOUT_MS=10000`, `API_DB_POOL_MAX=20`, `WORKER_DB_POOL_MAX=5`.

## 1. Bulk move of 50,000

From [bulk-run.txt](bench-results/20261221T081903Z/bulk-run.txt) and `bulk-run.json`:

| Metric | Value |
|---|---|
| Submit latency (validation, dedupe insert, 50K-row snapshot, commit) | **538 ms** |
| Queue wait (created → claimed; worker polls every 1 s) | 992 ms |
| Time to first visible progress (client poll every 500 ms) | 1,556 ms |
| Processing window (`startedAt` → `completedAt`) | 10.0 s |
| **Total wall clock** (submit → `completed` observed) | **11.2 s** |
| **Sustained throughput** | **5,000 items/s** |
| Final counts | 50,000 moved · 0 skipped · 1 attempt |

The two bulk runs during the load phases match this: 5,034 and 5,085 items/s, with 10.6–11.6 s wall clock.

Per-batch transaction time across 300 batches of 500 ([worker.log](bench-results/20261221T081903Z/worker.log)):
p50 **46 ms**, p95 66 ms, p99 84 ms, max 173 ms. There were zero transient failures (`lock_timeout`) in any run.

## 2. Interactive latency during the bulk run

From [interactive-load.txt](bench-results/20261221T081903Z/interactive-load.txt) and `interactive-load.json`.
Load was 10 virtual users, each iteration = `GET /opportunities?stage=<random>&limit=50` + `PATCH
/opportunities/:id/stage` on a random opportunity. Phases ran 30 s, or until the bulk job finished: phases
3 and 4 ran 11.6 s and 10.6 s, the job's runtime. The bulk job always runs on the **large** workspace.

| Phase | Requests | Errors | req/s | p50 ms | p95 ms | p99 ms | max ms |
|---|---:|---:|---:|---:|---:|---:|---:|
| 1 baseline · large ws | 148,514 | 0 | 4,950 | 1.9 | 3.3 | 4.3 | 47.9 |
| 2 baseline · small ws 2 | 151,309 | 0 | 5,043 | 1.9 | 3.2 | 4.1 | 19.1 |
| 3 **during bulk · large ws (same)** | 56,726 | 0 | 4,903 | 1.9 | 3.3 | 4.2 | 14.7 |
| 4 **during bulk · small ws 2 (different)** | 45,633 | 0 | 4,309 | 2.2 | 4.0 | 5.7 | 61.8 |

By operation (p50 / p95 / p99, ms):

| Phase | list | manual move (`PATCH`) |
|---|---|---|
| 1 baseline · large | 1.3 / 2.2 / 3.2 | 2.6 / 3.5 / 4.8 |
| 2 baseline · small | 1.3 / 2.1 / 3.0 | 2.5 / 3.4 / 4.5 |
| 3 during bulk · same ws | 1.4 / 2.2 / 3.2 | 2.6 / 3.6 / 4.7 |
| 4 during bulk · other ws | 1.5 / 2.7 / 4.0 | 2.9 / 4.5 / 6.5 |

In phase 3 the manual moves hit snapshot items while the job ran. The job reported **49,567 moved ·
433 `skipped_conflict`**: the version guard skipped every opportunity a user moved after the snapshot,
and no request errored.

## 3. Kill and resume

Run in `--local` mode: the script starts its own worker (`node dist/apps/worker/main.js`) and kills it with
`kill -9`. That is the closest equivalent of `docker compose kill -s SIGKILL worker` without Docker. From
[kill-resume.txt](bench-results/20261221T081903Z/kill-resume.txt):

| Metric | Value |
|---|---|
| Killed at | +6.9 s after submit, **movedCount = 30,500** (61 committed batches) |
| Worker downtime (kill → restart) | 5.6 s |
| Restart → job re-claimed (attempt 2) | 24.9 s, waiting out the dead worker's 30 s lease |
| Kill → resumed | 30.6 s (≈ `LEASE_SECONDS` + up to one poll interval) |
| Total wall clock (submit → completed) | 40.9 s |
| Final | 50,000 moved · 0 skipped · attempt 2 |

**`verify-job.sql`: all 12 checks `ok = t`.** The checks are: completed; 0 pending items; counts =
item statuses = total; transitions = moved; every moved item has exactly one transition with the right
from/to; no skipped item has a transition; nothing outside the snapshot; no duplicates. While the worker
was down the job showed `processing / running`, because the lease was still valid, with `movedCount`
frozen at 30,500 (committed batches only).

**`stalled` was not sampled in this run.** The restarted worker re-claimed the job within the same second
the lease expired, and the script samples once per second. The state is still observed:
`test/resume.spec.ts` asserts `health: "stalled"` after lease expiry, and the small-profile run of the
same script (8 s lease) printed `health=stalled` before the re-claim.

## Method

```bash
npm run build && npm run seed -- --profile=full --reset
bash scripts/bench/hardware.sh                                   > $OUT/hardware.txt
PORT=3100 node dist/apps/api/main.js & node dist/apps/worker/main.js &
npm run bench:bulk -- --api=http://localhost:3100 --out=$OUT      > $OUT/bulk-run.txt
npm run bench:load -- --api=http://localhost:3100 --profile=full --vus=10 --duration=30 --out=$OUT \
                                                                 > $OUT/interactive-load.txt
# stop the worker, re-seed, then:
API_URL=http://localhost:3100 bash scripts/bench/kill-resume.sh --local --kill-at=30000 --out=$OUT
```

Port 3100 was used because another local service already held port 3000 on the benchmark machine.

## Observations

- **Pacing dominates, by design.** A 500-item batch commits in ~46 ms (p50), then the worker sleeps 50 ms.
  About half of the 10 s processing window is the deliberate pause, so ~5,000 items/s is a throttle setting,
  not a ceiling. With `BATCH_PAUSE_MS=0` throughput would roughly double, at the cost of more contention
  for interactive traffic. No other batch size or pause was tried; these are the defaults.
- **Interactive latency barely moved.** In the same workspace, p50/p95/p99 during the bulk run match the
  baseline within 0.1 ms. Manual moves waited at most one 50 ms batch commit (max 14.7 ms observed) and
  always won. In the other workspace, p95 rose 3.2 → 4.0 ms and p99 4.1 → 5.7 ms, and one request hit
  61.8 ms. That is the shared-resource effect DESIGN.md §6 names (same Postgres CPU, IO and WAL, and here
  the same 8 laptop cores as the load generator), not a lock interaction.
- **The snapshot is the heaviest single step**: 538 ms inside the HTTP request for 50K rows. That is fine
  now, and it is the first thing to move into the worker at 10× (DESIGN.md §7).
- **Resume time is the lease**: ~30.6 s from kill to resumed. A shorter lease resumes faster but must stay
  above `BATCH_STATEMENT_TIMEOUT_MS`, and graceful SIGTERM avoids the wait entirely by releasing the lease.
- Caveat: everything runs on one machine (load generator, api, worker, DB), on Postgres 14 instead of 16.
  Absolute numbers will differ on dedicated hardware; the relative comparisons are the point.
