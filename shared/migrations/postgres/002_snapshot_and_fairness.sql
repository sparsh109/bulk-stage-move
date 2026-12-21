-- 002: worker-side chunked snapshot (§9) and fair scheduling across workspaces (§10).

-- Snapshot moves out of the submit request into the worker, as a resumable keyset scan.
ALTER TABLE bulk_jobs
  ADD COLUMN snapshot_cutoff   timestamptz,                   -- = created_at: rows created later are never included
  ADD COLUMN snapshot_cursor   uuid,                          -- last opportunity id scanned (keyset cursor)
  ADD COLUMN snapshot_done     boolean NOT NULL DEFAULT false,
  ADD COLUMN matched_at_submit int;                           -- bounded count seen at submit (shown while snapshotting)

-- Jobs created before this migration were snapshotted inside the submit request: nothing left to scan.
UPDATE bulk_jobs
SET snapshot_done = true, snapshot_cutoff = created_at, matched_at_submit = total_count;

-- Keyset scan of one workspace in id order (the snapshot cursor).
CREATE INDEX IF NOT EXISTS ix_opp_ws_id ON opportunities (workspace_id, id);

-- Fair scheduling: queued jobs are claimed least-recently-served workspace first.
ALTER TABLE workspaces ADD COLUMN last_bulk_claim_at timestamptz;
