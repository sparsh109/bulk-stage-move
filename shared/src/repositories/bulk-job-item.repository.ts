import type { BulkJobItemRow, SnapshotCandidate } from '../domains/bulk-job.types';
import type { Queryable } from './db';

/** All SQL on `bulk_job_items` — the snapshot, whose `pending` status is the move phase's resume cursor. */
export class BulkJobItemRepository {
  /**
   * Insert one snapshot chunk. ON CONFLICT (job_id, opportunity_id) DO NOTHING makes a replayed chunk
   * harmless. Returns the number of items actually inserted.
   */
  async insertSnapshotChunk(db: Queryable, jobId: string, rows: SnapshotCandidate[]): Promise<number> {
    if (rows.length === 0) return 0;
    const r = await db.query(
      `INSERT INTO bulk_job_items (job_id, opportunity_id, from_stage, expected_version)
       SELECT $1, x.id, x.stage, x.version
       FROM unnest($2::uuid[], $3::text[], $4::bigint[]) AS x(id, stage, version)
       ON CONFLICT (job_id, opportunity_id) DO NOTHING`,
      [jobId, rows.map((x) => x.id), rows.map((x) => x.stage), rows.map((x) => x.version)],
    );
    return r.rowCount ?? 0;
  }

  /** NEXT BATCH. The pending status IS the cursor (ix_items_pending; shrinks as the job runs). */
  async nextPending(db: Queryable, jobId: string, limit: number): Promise<BulkJobItemRow[]> {
    const r = await db.query<BulkJobItemRow>(
      `SELECT opportunity_id, from_stage, expected_version
       FROM bulk_job_items
       WHERE job_id = $1 AND status = 'pending'
       ORDER BY opportunity_id
       LIMIT $2`,
      [jobId, limit],
    );
    return r.rows;
  }

  /**
   * MARK ITEMS. Everything in the batch that did not move is a conflict (changed after the snapshot).
   * Returns the number of items marked (the caller checks it equals the batch size).
   */
  async markBatch(db: Queryable, jobId: string, ids: string[], movedIds: string[]): Promise<number> {
    const r = await db.query(
      `UPDATE bulk_job_items
       SET status = CASE WHEN opportunity_id = ANY($3::uuid[]) THEN 'moved' ELSE 'skipped_conflict' END,
           completed_at = now()
       WHERE job_id = $1 AND opportunity_id = ANY($2::uuid[]) AND status = 'pending'`,
      [jobId, ids, movedIds],
    );
    return r.rowCount ?? 0;
  }
}
