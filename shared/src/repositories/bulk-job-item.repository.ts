import type { BulkJobItemRow, CanonicalFilter } from '../domains/bulk-job.types';
import type { Queryable } from './db';
import { buildFilterSql } from './filter-sql';

/** All SQL on `bulk_job_items` — the snapshot, whose `pending` status is the resume cursor. */
export class BulkJobItemRepository {
  /**
   * Snapshot in ONE statement: a single consistent read of the matching set; nothing streams through Node
   * and no row locks are taken on opportunities. Rows already in the target stage are excluded.
   * LIMIT `limit` (cap + 1) lets the caller detect "too broad" without counting the whole match.
   * Returns the number of items inserted.
   */
  async insertSnapshotFromFilter(
    db: Queryable,
    s: { jobId: string; workspaceId: string; targetStage: string; filter: CanonicalFilter; limit: number },
  ): Promise<number> {
    const where = buildFilterSql(s.filter, 5);
    const r = await db.query(
      `INSERT INTO bulk_job_items (job_id, opportunity_id, from_stage, expected_version)
       SELECT $1, o.id, o.stage, o.version
       FROM opportunities o
       WHERE o.workspace_id = $2
         AND o.stage <> $3
         ${where.sql}
       LIMIT $4::int`,
      [s.jobId, s.workspaceId, s.targetStage, s.limit, ...where.params],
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
