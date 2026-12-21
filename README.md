# Bulk Stage Move

A CRM "Opportunities" backend (NestJS + PostgreSQL) with one feature that matters: moving up to **50,000**
opportunities to another pipeline stage **in the background** — idempotent, resumable after a crash,
observable, correct under concurrent manual edits, and isolated from other workspaces.

- **Design and trade-offs:** [DESIGN.md](DESIGN.md)
- **Measured results:** [BENCHMARKS.md](BENCHMARKS.md)

## Requirements

- Docker with Compose v2, **or**
- Node.js 20+ and PostgreSQL (16 recommended; tested locally on 14.19 — see *Environment notes*).

## Quick start (one command)

```bash
docker compose up --build
```

This starts Postgres, applies migrations, seeds the **small** dataset, then starts `api` (port 3000) and
`worker`. The `test` service runs the full suite against `bulk_test` and exits with its status.

```bash
docker compose run --rm test          # re-run the tests
docker compose up --scale worker=3    # more workers (SKIP LOCKED needs no coordination)
```

## Local without Docker

```bash
npm run setup            # Node check, npm ci, find/create Postgres DBs bulk + bulk_test, write .env, migrate, seed small
npm test                 # full suite (real Postgres, --runInBand)
npm run build
npm run start:api        # PORT from .env / env, default 3000
npm run start:worker     # in another terminal
```

`npm run setup` is idempotent. It uses, in order: a working `DATABASE_URL` already in `.env`; Docker
(`docker compose up -d postgres`); a local server on `localhost:5432` (creates `bulk` and `bulk_test` for
`$USER`). If none is available it prints install instructions.

## Seed

```bash
npm run seed -- --profile=small --reset   # Large: 20,000 + 5 small workspaces (2,000 … 5,000)
npm run seed -- --profile=full --reset    # Large: 500,000 + 5 small workspaces (benchmarks)
```

The seed is generated inside Postgres (`generate_series`, `setseed(0.42)`), so values are reproducible.
It uses fixed workspace IDs:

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

Each spec file opens with a comment naming the safety mechanism it proves, and what breaks without it.

| Spec | Proves |
|---|---|
| `idempotency` | 20 parallel identical submits → one job, all 202; replay header; new job after completion; canonical equivalence; 422 cap leaves nothing |
| `resume` | real worker process SIGKILLed **mid-transaction** of batch 4 → exactly 3 batches visible → `stalled` → resumed, `verify-job.sql` passes; SIGTERM is graceful |
| `fencing` | a zombie with an old token writes nothing after a re-claim |
| `concurrent-edit` | manual moves after the snapshot are skipped (deterministic) and never overwritten under a real race |
| `overlap` | two overlapping jobs → each record gets exactly one bulk transition |
| `isolation` | one running job per workspace (also under racing claimers); stalled jobs are never starved; attempt cap; 404 across workspaces |
| `job-runner` | lock_timeout is retried with back-off; give-up releases the lease; stop between batches; non-transient errors |
| `progress`, `job-health` | progress reflects committed state; all six health states |
| `foundation`, `migrations`, `seed`, `canonicalize`, `config` | Part 1, schema/indexes, seed exactness, hashing, config validation |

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

`bench:kill --local` starts and kills its own worker, so stop any other worker first.

## API

Every request needs the header `X-Workspace-Id: <uuid>`. A missing or invalid header returns
400 `INVALID_WORKSPACE_HEADER`; an unknown workspace returns 404 `WORKSPACE_NOT_FOUND`. A resource from
another workspace is a **404**, never a 403. Errors look like `{ "error": { "code", "message" } }`. Money
is accepted as a number or a decimal string and returned as a string (`"1250.00"`). Timestamps are
ISO-8601 UTC.

```bash
WS=11111111-1111-4111-8111-111111111111
API=http://localhost:3000
```

| Method | Path | Notes |
|---|---|---|
| `POST` | `/opportunities` | `{ name, value, ownerId, stage?="new_lead", status?="open" }` → 201. Creates no transition. |
| `PATCH` | `/opportunities/:id/stage` | `{ toStage }` → 200. Manual move: always wins, bumps `version`, writes a `manual` transition. Moving to the current stage is a no-op. |
| `GET` | `/opportunities?stage=&limit=50&cursor=` | Keyset pagination (`limit` ≤ 200; `cursor` = last id) → `{ items, nextCursor }` |
| `POST` | `/bulk-jobs` | `{ filter, targetStage }` → **202** for a new job *and* for a replay (`Idempotent-Replayed: true`). 422 `FILTER_TOO_BROAD` above 50,000. |
| `GET` | `/bulk-jobs/:id` | Progress plus `health` ∈ queued · waiting · running · stalled · completed · failed |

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

Example `GET /bulk-jobs/:id` response:

```json
{ "jobId": "…", "workspaceId": "…", "status": "processing", "health": "running",
  "targetStage": "proposal_sent", "filter": { "stage": "qualified", "status": "open" },
  "totalCount": 50000, "movedCount": 29880, "skippedCount": 120, "remainingCount": 20000,
  "attemptCount": 1, "itemsPerSecond": 812.4, "createdAt": "…", "startedAt": "…",
  "lastProgressAt": "…", "leaseExpiresAt": "…", "completedAt": null, "blockedByJobId": null, "error": null }
```

**A half-applied job** has `status: processing`. Some opportunities are already in the target stage and
the rest are in their old stages, and the counts cover committed batches only. Each 500-item batch is
atomic; the 50K operation as a whole is not. After a crash the job shows `stalled` once the lease expires,
and any worker resumes it from the `pending` items.

## Configuration

| Env var | Default | Used by | Meaning |
|---|---|---|---|
| `DATABASE_URL` | `postgres://postgres:postgres@localhost:5432/bulk` | both | |
| `TEST_DATABASE_URL` | `…/bulk_test` | tests | |
| `PORT` | `3000` | api | |
| `API_DB_POOL_MAX` | `20` | api | API pool size |
| `MAX_BULK_SIZE` | `50000` | api | Snapshot cap; more → 422 |
| `SNAPSHOT_STATEMENT_TIMEOUT_MS` | `15000` | api | `statement_timeout` for the submit transaction |
| `WORKER_CONCURRENCY` | `4` | worker | Slot loops per worker process (global cap = replicas × this) |
| `WORKER_DB_POOL_MAX` | `WORKER_CONCURRENCY + 1` | worker | Separate, small pool |
| `POLL_INTERVAL_MS` | `1000` | worker | Idle poll interval |
| `BATCH_SIZE` | `500` | worker | Items per batch transaction |
| `BATCH_PAUSE_MS` | `50` | worker | Sleep between batches (pacing) |
| `LEASE_SECONDS` | `30` | worker | Job lease, renewed by every batch |
| `MAX_ATTEMPTS` | `5` | worker | Claims allowed before the job → `failed` |
| `BATCH_LOCK_TIMEOUT_MS` | `2000` | worker | `lock_timeout` per batch |
| `BATCH_STATEMENT_TIMEOUT_MS` | `10000` | worker | `statement_timeout` per batch; must be < lease (checked at startup) |
| `BATCH_MAX_TRANSIENT_RETRIES` | `10` | worker | Consecutive transient failures before releasing the lease |
| `CRASH_AFTER_BATCHES` | unset | worker | **Test only:** SIGKILL itself before COMMIT of batch N+1 |

## Implemented / not implemented

**Implemented:** workspace guard; create, manual move and list opportunities; bulk submit with server-side
idempotency, snapshot and 50K cap; worker with lease, fencing, version guard, pacing, retries, graceful
shutdown and crash recovery; progress with health; deterministic seed; tests; benchmark scripts; Docker.

**Not implemented (out of scope by design):** UI · authentication · board/pipeline summaries, per-stage
counts, value rollups · filtering/sorting beyond the documented filter · downstream automation events ·
deployment/CI/Kubernetes · custom fields, contacts, notes, tasks · exhaustive validation/error taxonomy ·
message queues (SQS/Kafka/Redis) · **cancel endpoint** · **client `Idempotency-Key`** · **per-workspace
pipelines** · opportunity deletion.

## Assumptions

1. The stage catalogue is fixed and shared across workspaces (12 constants). Per-workspace pipelines would need a `pipeline_stages` table.
2. "Date range" filters on `created_at`: `createdFrom` inclusive, `createdTo` exclusive. Only **absolute** ISO-8601 date-times with an explicit offset (`Z` or `±hh:mm`) are accepted, so a filter never depends on server time zone or "now".
3. Value range bounds are inclusive.
4. A bulk filter must contain at least one field. `filter.stage` equal to `targetStage` is rejected (a no-op job).
5. A filter matching more than 50,000 opportunities is rejected with 422 and no job is created; the user narrows the filter.
6. Opportunities already in the target stage are excluded from the snapshot.
7. A job ends `completed` with `skippedCount ≥ 0`. `failed` is reserved for job-level failure after `MAX_ATTEMPTS`.
8. Manual moves are last-writer-wins for users. Bulk never overwrites a change made after its snapshot.
9. A manual move to the current stage is a no-op (200, no transition, no version bump).
10. Opportunity deletion is out of scope (hence no FK from items to opportunities).
11. No authentication: `X-Workspace-Id` is trusted once the workspace is known to exist.
12. Idempotency without a client key: identical *active* requests dedupe; an identical request after completion creates a new job.
13. A non-UUID `:id` in a path is reported as 404 (it cannot exist), not 400.
14. Each re-claim increments `attempt_count`, including after a graceful release (SIGTERM), so `MAX_ATTEMPTS` counts claims, not crashes.

## Environment notes (authoring machine)

- Docker was **not installed** on the machine this was built on. The compose path was checked statically
  (YAML parsed, dependency chain reviewed) and by running each container command locally
  (`npm run migrate`, `npm run seed`, `NODE_ENV=production npm test`, `node dist/apps/*/main.js`). It was
  **not executed end to end** here.
- Local tests and benchmarks ran on Homebrew **PostgreSQL 14.19**. Everything used (partial unique indexes,
  `SKIP LOCKED`, `ON CONFLICT`, `gen_random_uuid`) is identical on 16, which compose uses.
