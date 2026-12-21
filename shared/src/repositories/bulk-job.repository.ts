import type {
  BulkJobProgressRow,
  BulkJobSummaryRow,
  CanonicalFilter,
  SnapshotState,
} from '../domains/bulk-job.types';
import type { Queryable } from './db';

export interface ClaimedRow {
  id: string;
  workspace_id: string;
  target_stage: string;
  attempt_count: number;
}

/** Recorded on a job whose snapshot hit MAX_BULK_SIZE (rows moved INTO the filter after submit). */
export const SNAPSHOT_TRUNCATED = 'snapshot truncated at cap';

const SUMMARY_COLUMNS = 'id, status, total_count, created_at, snapshot_done, matched_at_submit';

/** All SQL on `bulk_jobs` — which is also the work queue. */
export class BulkJobRepository {
  /**
   * Claim the dedupe slot. No conflict target: any unique violation (uq_active_request) → false.
   * If an identical active job is mid-creation in another transaction, this waits for it to commit or roll
   * back; we then either see the conflict or proceed on our own. Insert this FIRST in the submit
   * transaction so a concurrent duplicate blocks here instead of counting a second time.
   * snapshot_cutoff = now() = created_at: the transaction's start time, the instant the snapshot refers to.
   */
  async insertIfAbsent(
    db: Queryable,
    j: { id: string; workspaceId: string; requestHash: string; filter: CanonicalFilter; targetStage: string },
  ): Promise<boolean> {
    const r = await db.query(
      `INSERT INTO bulk_jobs (id, workspace_id, request_hash, filters, target_stage, status, snapshot_cutoff)
       VALUES ($1, $2, $3, $4::jsonb, $5, 'queued', now())
       ON CONFLICT DO NOTHING
       RETURNING id`,
      [j.id, j.workspaceId, j.requestHash, JSON.stringify(j.filter), j.targetStage],
    );
    return r.rowCount === 1;
  }

  /** Nothing matched at submit: the job is born completed with an empty, finished snapshot. */
  async completeEmpty(db: Queryable, id: string): Promise<BulkJobSummaryRow> {
    const r = await db.query<BulkJobSummaryRow>(
      `UPDATE bulk_jobs
       SET status = 'completed', completed_at = now(), total_count = 0, snapshot_done = true, matched_at_submit = 0
       WHERE id = $1
       RETURNING ${SUMMARY_COLUMNS}`,
      [id],
    );
    return r.rows[0];
  }

  /** Record the bounded count seen at submit (shown as the job size until the snapshot is done). */
  async setMatchedAtSubmit(db: Queryable, id: string, count: number): Promise<BulkJobSummaryRow> {
    const r = await db.query<BulkJobSummaryRow>(
      `UPDATE bulk_jobs SET matched_at_submit = $2 WHERE id = $1 RETURNING ${SUMMARY_COLUMNS}`,
      [id, count],
    );
    return r.rows[0];
  }

  /** The active job for an identical request (the replay path of submit). */
  async findActiveByHash(
    db: Queryable,
    workspaceId: string,
    hash: string,
  ): Promise<BulkJobSummaryRow | null> {
    const r = await db.query<BulkJobSummaryRow>(
      `SELECT ${SUMMARY_COLUMNS} FROM bulk_jobs
       WHERE workspace_id = $1 AND request_hash = $2 AND status IN ('queued','processing')
       ORDER BY created_at DESC LIMIT 1`,
      [workspaceId, hash],
    );
    return r.rows[0] ?? null;
  }

  /**
   * One query: the job, DB time (health never uses the API clock), and the job blocking it, if any.
   * blocked_by mirrors the claim predicate: a queued job is blocked by ANY processing job of its
   * workspace (live or stalled); for a processing job only a live one would matter (cannot exist).
   */
  async findForProgress(db: Queryable, workspaceId: string, id: string): Promise<BulkJobProgressRow | null> {
    const r = await db.query<BulkJobProgressRow>(
      `SELECT j.*, now() AS db_now,
         (SELECT a.id FROM bulk_jobs a
          WHERE a.workspace_id = j.workspace_id AND a.id <> j.id
            AND a.status = 'processing'
            AND (j.status = 'queued' OR a.locked_until > now())
          LIMIT 1) AS blocked_by
       FROM bulk_jobs j
       WHERE j.id = $1 AND j.workspace_id = $2`,
      [id, workspaceId],
    );
    return r.rows[0] ?? null;
  }

  /**
   * Claim the oldest claimable job: queued, or processing with an EXPIRED lease (crash recovery).
   * Throws 23505 (uq_one_running_per_ws) when another claimer won the race for the same workspace.
   */
  async claim(db: Queryable, leaseSeconds: number): Promise<ClaimedRow | null> {
    // Lease interval built from a parameter (no interpolation). attempt_count + 1 is the new fencing token.
    // FOR UPDATE SKIP LOCKED: concurrent claimers never block each other, and a job whose row is locked
    // by an in-flight batch transaction is skipped.
    // NOT EXISTS (deviation from the original spec SQL, see DESIGN.md): a QUEUED job is blocked by ANY
    // processing job of its workspace (live or expired); an expired job only by a live one. Otherwise an
    // older queued job is picked ahead of a stalled one, hits uq_one_running_per_ws on every poll, and the
    // stalled job is never resumed.
    const r = await db.query<ClaimedRow>(
      `UPDATE bulk_jobs
       SET status        = 'processing',
           locked_until  = now() + $1::int * interval '1 second',
           attempt_count = attempt_count + 1,
           started_at    = coalesce(started_at, now()),
           -- a new attempt clears the previous attempt's error, but not the permanent truncation note
           error         = CASE WHEN error = $2 THEN error ELSE NULL END
       WHERE id = (
         SELECT j.id FROM bulk_jobs j
         WHERE (j.status = 'queued' OR (j.status = 'processing' AND j.locked_until < now()))
           AND NOT EXISTS (
             SELECT 1 FROM bulk_jobs a
             WHERE a.workspace_id = j.workspace_id AND a.id <> j.id
               AND a.status = 'processing'
               AND (j.status = 'queued' OR a.locked_until > now()))
         ORDER BY j.created_at
         FOR UPDATE SKIP LOCKED
         LIMIT 1)
       RETURNING id, workspace_id, target_stage, attempt_count`,
      [leaseSeconds, SNAPSHOT_TRUNCATED],
    );
    return r.rows[0] ?? null;
  }

  /**
   * FENCE + HEARTBEAT. Proves we still own the lease (token = attempt_count) and row-locks the job until
   * COMMIT, so a zombie and a new owner can never interleave batches. false → someone else owns the job
   * (or it is finished) → the caller must write nothing.
   */
  async fence(db: Queryable, id: string, token: number, leaseSeconds: number): Promise<boolean> {
    const r = await db.query(
      `UPDATE bulk_jobs SET locked_until = now() + $3::int * interval '1 second'
       WHERE id = $1 AND status = 'processing' AND attempt_count = $2
       RETURNING id`,
      [id, token, leaseSeconds],
    );
    return r.rowCount === 1;
  }

  /** Nothing left → complete the job (call inside a fenced transaction). */
  async complete(db: Queryable, id: string): Promise<void> {
    await db.query(
      `UPDATE bulk_jobs
       SET status = 'completed', completed_at = now(), locked_until = NULL, last_progress_at = now()
       WHERE id = $1`,
      [id],
    );
  }

  /** COMMITTED PROGRESS, in the batch's transaction: counters can never drift from the items. */
  async addCounters(db: Queryable, id: string, moved: number, skipped: number): Promise<void> {
    await db.query(
      `UPDATE bulk_jobs
       SET moved_count = moved_count + $2, skipped_count = skipped_count + $3, last_progress_at = now()
       WHERE id = $1`,
      [id, moved, skipped],
    );
  }

  /** Fenced terminal failure: only the current owner (token) can fail the job. */
  async fail(db: Queryable, id: string, token: number, message: string): Promise<boolean> {
    const r = await db.query(
      `UPDATE bulk_jobs SET status = 'failed', error = $3, locked_until = NULL, completed_at = now()
       WHERE id = $1 AND status = 'processing' AND attempt_count = $2`,
      [id, token, message],
    );
    return r.rowCount === 1;
  }

  /**
   * Hand the job back immediately (graceful shutdown / giving up after transient errors) by expiring the
   * lease. Fenced: a stale owner cannot release a lease it no longer holds.
   */
  async releaseLease(db: Queryable, id: string, token: number): Promise<boolean> {
    const r = await db.query(
      `UPDATE bulk_jobs SET locked_until = now() - interval '1 second'
       WHERE id = $1 AND status = 'processing' AND attempt_count = $2`,
      [id, token],
    );
    return r.rowCount === 1;
  }

  /** Snapshot-phase state; read after the fence in the same transaction (the job row is locked by us). */
  async snapshotState(db: Queryable, id: string): Promise<SnapshotState> {
    const r = await db.query<SnapshotState>(
      `SELECT workspace_id, target_stage, filters, snapshot_cutoff, snapshot_cursor, snapshot_done, total_count
       FROM bulk_jobs WHERE id = $1`,
      [id],
    );
    return r.rows[0];
  }

  /**
   * SNAPSHOT PROGRESS, in the chunk's transaction: the cursor, the item count and the items themselves
   * commit together, so a crash resumes exactly after the last committed chunk.
   */
  async advanceSnapshot(
    db: Queryable,
    id: string,
    a: { cursor: string | null; inserted: number; done: boolean; error: string | null },
  ): Promise<void> {
    await db.query(
      `UPDATE bulk_jobs
       SET snapshot_cursor  = coalesce($2::uuid, snapshot_cursor),
           total_count      = total_count + $3,
           snapshot_done    = $4,
           error            = coalesce($5, error),
           last_progress_at = now()
       WHERE id = $1`,
      [id, a.cursor, a.inserted, a.done, a.error],
    );
  }

  /** Fenced: record a job-level error only if we still own the job. */
  async recordError(db: Queryable, id: string, token: number, message: string): Promise<void> {
    await db.query(`UPDATE bulk_jobs SET error = $3 WHERE id = $1 AND attempt_count = $2`, [
      id,
      token,
      message,
    ]);
  }
}
