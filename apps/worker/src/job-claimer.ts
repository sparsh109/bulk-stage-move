import { Pool } from 'pg';
import { PG, pgCode } from '@app/db/pg-errors';
import { AppConfig } from '@app/domain/config';

export interface ClaimedJob {
  id: string;
  workspaceId: string;
  targetStage: string;
  /** Fencing token = attempt_count at claim time. Every write by this owner must present it. */
  token: number;
}

/**
 * Claims the oldest claimable job: queued, or processing with an EXPIRED lease (crash recovery).
 * Returns null when nothing is claimable.
 */
export async function claimJob(pool: Pool, cfg: AppConfig): Promise<ClaimedJob | null> {
  let row: { id: string; workspace_id: string; target_stage: string; attempt_count: number } | undefined;
  try {
    // Lease interval built from a parameter (no interpolation). attempt_count + 1 is the new fencing token.
    // FOR UPDATE SKIP LOCKED: concurrent claimers never block each other, and a job whose row is locked
    // by an in-flight batch transaction is skipped.
    // NOT EXISTS (deviation from the original spec SQL, see DESIGN.md): a QUEUED job is blocked by ANY
    // processing job of its workspace (live or expired); an expired job only by a live one. Otherwise an
    // older queued job is picked ahead of a stalled one, hits uq_one_running_per_ws on every poll, and the
    // stalled job is never resumed.
    const r = await pool.query(
      `UPDATE bulk_jobs
       SET status        = 'processing',
           locked_until  = now() + $1::int * interval '1 second',
           attempt_count = attempt_count + 1,
           started_at    = coalesce(started_at, now()),
           error         = NULL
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
      [cfg.LEASE_SECONDS],
    );
    row = r.rows[0];
  } catch (e) {
    // uq_one_running_per_ws: another claimer won the race for this workspace. Not an error.
    if (pgCode(e) === PG.UNIQUE_VIOLATION) return null;
    throw e;
  }
  if (!row) return null;
  if (row.attempt_count > cfg.MAX_ATTEMPTS) {
    await failJob(pool, row.id, row.attempt_count, 'max attempts exceeded');
    return null;
  }
  return {
    id: row.id,
    workspaceId: row.workspace_id,
    targetStage: row.target_stage,
    token: row.attempt_count,
  };
}

/** Fenced terminal failure: only the current owner (token) can fail the job. */
export async function failJob(pool: Pool, id: string, token: number, message: string): Promise<boolean> {
  const r = await pool.query(
    `UPDATE bulk_jobs SET status = 'failed', error = $3, locked_until = NULL, completed_at = now()
     WHERE id = $1 AND status = 'processing' AND attempt_count = $2`,
    [id, token, message],
  );
  return r.rowCount === 1;
}

/**
 * Hand the job back immediately (graceful shutdown / giving up after transient errors) by expiring
 * the lease. Fenced: a stale owner cannot release a lease it no longer holds.
 */
export async function releaseLease(pool: Pool, id: string, token: number): Promise<boolean> {
  const r = await pool.query(
    `UPDATE bulk_jobs SET locked_until = now() - interval '1 second'
     WHERE id = $1 AND status = 'processing' AND attempt_count = $2`,
    [id, token],
  );
  return r.rowCount === 1;
}
