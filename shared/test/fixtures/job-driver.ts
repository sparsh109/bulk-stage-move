import type { ClaimedJob } from '../../src/domains/bulk-job.types';
import {
  BulkJobItemRepository,
  BulkJobRepository,
  OpportunityRepository,
  withTransaction,
} from '../../src/repositories';
import { testPool } from './db';

/**
 * A minimal stand-in for the worker, built only from the shared repositories, so api tests can drive a job
 * through its states (claim → batches → completed/failed) without depending on the worker package.
 * It performs the same fenced batch transaction as the worker: fence → next pending → guarded move → mark
 * → counters.
 */
const jobs = new BulkJobRepository();
const items = new BulkJobItemRepository();
const opportunities = new OpportunityRepository();

/** Claims the first claimable job in sweep order (what a worker would get first), like the worker's claim. */
export async function claimNext(leaseSeconds = 2): Promise<ClaimedJob | null> {
  const [next] = await jobs.findClaimable(testPool(), 1);
  const row = next ? await jobs.claimById(testPool(), next.id, leaseSeconds) : null;
  return row
    ? { id: row.id, workspaceId: row.workspace_id, targetStage: row.target_stage, token: row.attempt_count }
    : null;
}

/**
 * Runs the whole snapshot phase of a claimed job (fenced chunks, keyset cursor), like the worker's
 * SnapshotService but without pacing or a size cap.
 */
export async function runSnapshot(
  job: ClaimedJob,
  chunkSize = 1000,
  leaseSeconds = 2,
): Promise<'done' | 'lost_lease'> {
  for (;;) {
    const r = await withTransaction(testPool(), async (db) => {
      if (!(await jobs.fence(db, job.id, job.token, leaseSeconds))) return 'lost_lease' as const;
      const st = await jobs.snapshotState(db, job.id);
      if (st.snapshot_done) return 'done' as const;
      const rows = await opportunities.nextSnapshotChunk(db, {
        workspaceId: st.workspace_id,
        targetStage: st.target_stage,
        filter: st.filters,
        cutoff: st.snapshot_cutoff,
        cursor: st.snapshot_cursor,
        limit: chunkSize,
      });
      const inserted = await items.insertSnapshotChunk(db, job.id, rows);
      const done = rows.length < chunkSize;
      await jobs.advanceSnapshot(db, job.id, {
        cursor: rows.at(-1)?.id ?? null,
        inserted,
        done,
        error: null,
      });
      return done ? ('done' as const) : ('more' as const);
    });
    if (r !== 'more') return r;
  }
}

export async function runOneBatch(
  job: ClaimedJob,
  batchSize = 100,
  leaseSeconds = 2,
): Promise<'progress' | 'completed' | 'lost_lease'> {
  return withTransaction(testPool(), async (db) => {
    if (!(await jobs.fence(db, job.id, job.token, leaseSeconds))) return 'lost_lease';
    const batch = await items.nextPending(db, job.id, batchSize);
    if (batch.length === 0) {
      await jobs.complete(db, job.id);
      return 'completed';
    }
    const ids = batch.map((b) => b.opportunity_id);
    const moved = await opportunities.guardedBulkMove(db, {
      workspaceId: job.workspaceId,
      jobId: job.id,
      targetStage: job.targetStage,
      ids,
      fromStages: batch.map((b) => b.from_stage),
      expectedVersions: batch.map((b) => b.expected_version),
    });
    await items.markBatch(db, job.id, ids, moved);
    await jobs.addCounters(db, job.id, moved.length, ids.length - moved.length);
    return 'progress';
  });
}

export async function runJobToCompletion(
  job: ClaimedJob,
  batchSize = 100,
): Promise<'completed' | 'lost_lease'> {
  for (let i = 0; i < 100_000; i++) {
    const r = await runOneBatch(job, batchSize);
    if (r !== 'progress') return r;
  }
  throw new Error('runJobToCompletion: too many batches');
}

export async function failJob(job: ClaimedJob, message: string): Promise<boolean> {
  return jobs.fail(testPool(), job.id, job.token, message);
}
