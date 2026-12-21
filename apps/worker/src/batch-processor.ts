import { Pool } from 'pg';
import { AppConfig } from '@app/domain/config';
import { ClaimedJob } from './job-claimer';

export interface BatchResult {
  outcome: 'progress' | 'completed' | 'lost_lease';
  moved: number;
  skipped: number;
}

export interface BatchHooks {
  /** Called after all writes of the batch and BEFORE COMMIT. Used only by the crash test hook. */
  beforeCommit?: () => void;
}

interface ItemRow {
  opportunity_id: string;
  from_stage: string;
  expected_version: number;
}

/** Sentinel for "rolled back on purpose". */
class LostLease extends Error {}

/**
 * Processes ONE batch of a job in ONE transaction: fence + heartbeat, read next pending items, guarded
 * move + transitions, mark items, bump counters. Either all of it commits or none of it does, so a crash
 * at any point leaves no partial batch and the `pending` items are an exact resume cursor.
 */
export async function runBatch(
  pool: Pool,
  job: ClaimedJob,
  cfg: AppConfig,
  hooks: BatchHooks = {},
): Promise<BatchResult> {
  const client = await pool.connect();
  let broken = false;
  try {
    await client.query('BEGIN');
    // SET LOCAL takes no bind parameters: values are validated integers from config.
    // lock_timeout: back off instead of queueing behind interactive writes (manual moves win).
    // statement_timeout: < lease, so a slow batch can never outlive the lease it runs under.
    await client.query(`SET LOCAL lock_timeout = '${cfg.BATCH_LOCK_TIMEOUT_MS}ms'`);
    await client.query(`SET LOCAL statement_timeout = '${cfg.BATCH_STATEMENT_TIMEOUT_MS}ms'`);

    // (1) FENCE + HEARTBEAT. Proves we still own the lease (token = attempt_count) and row-locks the job
    //     until COMMIT, so a zombie and a new owner can never interleave batches.
    //     0 rows → someone else owns the job (or it is finished) → write nothing.
    const fence = await client.query(
      `UPDATE bulk_jobs SET locked_until = now() + $3::int * interval '1 second'
       WHERE id = $1 AND status = 'processing' AND attempt_count = $2
       RETURNING id`,
      [job.id, job.token, cfg.LEASE_SECONDS],
    );
    if (fence.rowCount === 0) throw new LostLease();

    // (2) NEXT BATCH. The pending status IS the cursor (ix_items_pending; shrinks as the job runs).
    const batch = await client.query<ItemRow>(
      `SELECT opportunity_id, from_stage, expected_version
       FROM bulk_job_items
       WHERE job_id = $1 AND status = 'pending'
       ORDER BY opportunity_id
       LIMIT $2`,
      [job.id, cfg.BATCH_SIZE],
    );

    // (2a) Nothing left → complete the job.
    if (batch.rowCount === 0) {
      await client.query(
        `UPDATE bulk_jobs
         SET status = 'completed', completed_at = now(), locked_until = NULL, last_progress_at = now()
         WHERE id = $1`,
        [job.id],
      );
      hooks.beforeCommit?.();
      await client.query('COMMIT');
      return { outcome: 'completed', moved: 0, skipped: 0 };
    }

    const ids = batch.rows.map((r) => r.opportunity_id);
    const fromStages = batch.rows.map((r) => r.from_stage);
    const versions = batch.rows.map((r) => r.expected_version);

    // (3) GUARDED MOVE + TRANSITIONS in one statement. Only rows whose version is unchanged since the
    //     snapshot move. Under READ COMMITTED, a row being changed by a concurrent manual move is re-checked
    //     after its lock is released and then fails the version predicate → not moved (manual wins).
    //     The transition is written for exactly the rows that moved, with the snapshot's from_stage.
    const moved = await client.query<{ id: string }>(
      `WITH batch AS (
         SELECT * FROM unnest($1::uuid[], $2::text[], $3::bigint[])
                AS b(opportunity_id, from_stage, expected_version)
       ),
       moved AS (
         UPDATE opportunities o
         SET stage = $4, version = o.version + 1, updated_at = now()
         FROM batch b
         WHERE o.id = b.opportunity_id
           AND o.workspace_id = $5
           AND o.version = b.expected_version
         RETURNING o.id, b.from_stage
       ),
       ins AS (
         INSERT INTO opportunity_transitions (workspace_id, opportunity_id, from_stage, to_stage, source, bulk_job_id)
         SELECT $5, m.id, m.from_stage, $4, 'bulk', $6 FROM moved m
       )
       SELECT id FROM moved`,
      [ids, fromStages, versions, job.targetStage, job.workspaceId, job.id],
    );
    const movedIds = moved.rows.map((r) => r.id);

    // (4) MARK ITEMS. Everything in the batch that did not move is a conflict (changed after the snapshot).
    const marked = await client.query(
      `UPDATE bulk_job_items
       SET status = CASE WHEN opportunity_id = ANY($3::uuid[]) THEN 'moved' ELSE 'skipped_conflict' END,
           completed_at = now()
       WHERE job_id = $1 AND opportunity_id = ANY($2::uuid[]) AND status = 'pending'`,
      [job.id, ids, movedIds],
    );
    // Sanity: the job row lock from (1) means nobody else can have touched these items.
    if (marked.rowCount !== ids.length) {
      throw new Error(`marked ${marked.rowCount} items, expected ${ids.length} (job ${job.id})`);
    }

    // (5) COMMITTED PROGRESS, same transaction: counters can never drift from the items.
    const skipped = ids.length - movedIds.length;
    await client.query(
      `UPDATE bulk_jobs
       SET moved_count = moved_count + $2, skipped_count = skipped_count + $3, last_progress_at = now()
       WHERE id = $1`,
      [job.id, movedIds.length, skipped],
    );

    hooks.beforeCommit?.();
    await client.query('COMMIT');
    return { outcome: 'progress', moved: movedIds.length, skipped };
  } catch (e) {
    try {
      await client.query('ROLLBACK');
    } catch {
      broken = true;
    }
    if (e instanceof LostLease) return { outcome: 'lost_lease', moved: 0, skipped: 0 };
    throw e;
  } finally {
    client.release(broken);
  }
}
