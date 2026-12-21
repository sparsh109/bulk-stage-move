CREATE EXTENSION IF NOT EXISTS pgcrypto;  -- gen_random_uuid() (built-in on PG13+, harmless)

-- ───────────────────────── workspaces
CREATE TABLE workspaces (
  id         uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  name       text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);

-- ───────────────────────── opportunities
CREATE TABLE opportunities (
  id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id uuid NOT NULL REFERENCES workspaces(id),
  name         text NOT NULL,
  value        numeric(14,2) NOT NULL CHECK (value >= 0),
  status       text NOT NULL CHECK (status IN ('open','won','lost','abandoned')),
  owner_id     uuid NOT NULL,
  stage        text NOT NULL,                     -- validated against STAGES in code
  version      bigint NOT NULL DEFAULT 1,         -- bumped on EVERY write (manual + bulk); bulk guard compares it
  created_at   timestamptz NOT NULL DEFAULT now(),
  updated_at   timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX ix_opp_ws_stage   ON opportunities (workspace_id, stage, id);        -- list by stage (keyset) + stage filter
CREATE INDEX ix_opp_ws_owner   ON opportunities (workspace_id, owner_id, stage);  -- owner filter
CREATE INDEX ix_opp_ws_created ON opportunities (workspace_id, created_at);       -- date-range filter
-- No index for value range: applied as a residual filter. Every extra index slows bulk moves
-- (stage is indexed, so each move updates every index on the row and cannot be a HOT update).

-- ───────────────────────── bulk_jobs  (also acts as the work queue)
CREATE TABLE bulk_jobs (
  id               uuid PRIMARY KEY,                -- generated in app (crypto.randomUUID)
  workspace_id     uuid NOT NULL REFERENCES workspaces(id),
  request_hash     text NOT NULL,                   -- SHA-256 hex of canonical request
  filters          jsonb NOT NULL,                  -- canonical filter
  target_stage     text NOT NULL,
  status           text NOT NULL DEFAULT 'queued'
                   CHECK (status IN ('queued','processing','completed','failed')),
  total_count      int NOT NULL DEFAULT 0,
  moved_count      int NOT NULL DEFAULT 0,
  skipped_count    int NOT NULL DEFAULT 0,
  locked_until     timestamptz,                     -- lease expiry; renewed by every batch
  attempt_count    int NOT NULL DEFAULT 0,          -- retry cap AND fencing token
  error            text,
  created_at       timestamptz NOT NULL DEFAULT now(),
  started_at       timestamptz,
  last_progress_at timestamptz,
  completed_at     timestamptz,
  CHECK (moved_count + skipped_count <= total_count) -- tripwire: a counting bug fails loudly
);

-- Idempotency: at most one ACTIVE job per identical request. Completed/failed jobs are excluded,
-- so the same operation can legitimately run again later.
CREATE UNIQUE INDEX uq_active_request
  ON bulk_jobs (workspace_id, request_hash) WHERE status IN ('queued','processing');

-- Isolation: at most one RUNNING job per workspace.
CREATE UNIQUE INDEX uq_one_running_per_ws
  ON bulk_jobs (workspace_id) WHERE status = 'processing';

-- Claim scan: equality on status jumps straight to queued/processing rows, oldest first.
CREATE INDEX ix_jobs_status_created ON bulk_jobs (status, created_at);

-- ───────────────────────── bulk_job_items  (the snapshot)
CREATE TABLE bulk_job_items (
  job_id           uuid NOT NULL REFERENCES bulk_jobs(id),
  opportunity_id   uuid NOT NULL,                   -- no FK: rows come from opportunities in the same statement
  from_stage       text NOT NULL,                   -- captured at snapshot; written to the transition
  expected_version bigint NOT NULL,                 -- captured at snapshot; the version guard
  status           text NOT NULL DEFAULT 'pending'
                   CHECK (status IN ('pending','moved','skipped_conflict')),
  completed_at     timestamptz,
  PRIMARY KEY (job_id, opportunity_id)              -- an opportunity can appear at most once per job
);
-- Resume cursor: only unprocessed items; shrinks as the job runs, so every batch read stays cheap.
CREATE INDEX ix_items_pending
  ON bulk_job_items (job_id, opportunity_id) WHERE status = 'pending';

-- ───────────────────────── opportunity_transitions  (append-only audit)
CREATE TABLE opportunity_transitions (
  id             bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  workspace_id   uuid NOT NULL,
  opportunity_id uuid NOT NULL REFERENCES opportunities(id),
  from_stage     text NOT NULL,
  to_stage       text NOT NULL,
  source         text NOT NULL CHECK (source IN ('manual','bulk')),
  bulk_job_id    uuid REFERENCES bulk_jobs(id),     -- NULL for manual moves
  created_at     timestamptz NOT NULL DEFAULT now(),
  CHECK ((source = 'bulk') = (bulk_job_id IS NOT NULL))
);
-- Last line of defence: at most one bulk transition per (job, opportunity). Manual rows (NULL job) are not restricted.
CREATE UNIQUE INDEX uq_transition_job_opp
  ON opportunity_transitions (bulk_job_id, opportunity_id) WHERE bulk_job_id IS NOT NULL;
CREATE INDEX ix_transition_opp ON opportunity_transitions (opportunity_id, created_at);
