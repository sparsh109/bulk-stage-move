import type { ClaimedJob, Logger } from '@bulk/shared';
import {
  BulkJobItemRepository,
  BulkJobRepository,
  OpportunityRepository,
  withTransaction,
} from '@bulk/shared/repositories';
import type { Pool } from 'pg';
import type { StepLoop } from './step-loop';

export interface BulkMoveConfig {
  BATCH_SIZE: number;
  LEASE_SECONDS: number;
  BATCH_LOCK_TIMEOUT_MS: number;
  BATCH_STATEMENT_TIMEOUT_MS: number;
}

export interface BatchResult {
  outcome: 'progress' | 'completed' | 'lost_lease';
  moved: number;
  skipped: number;
}

export type JobOutcome = 'completed' | 'lost_lease' | 'stopped' | 'gave_up' | 'error';

export interface BatchHooks {
  /** Called after all writes of a batch and BEFORE its COMMIT. Used only by the crash test hook. */
  beforeCommit?: () => void;
}

/** Sentinel for "rolled back on purpose". */
class LostLease extends Error {}

/** The move phase: drives a claimed job batch by batch. */
export class BulkMoveService {
  constructor(
    private readonly pool: Pool,
    private readonly jobs: BulkJobRepository,
    private readonly items: BulkJobItemRepository,
    private readonly opportunities: OpportunityRepository,
    private readonly loop: StepLoop,
    private readonly config: BulkMoveConfig,
    private readonly logger: Logger,
    private readonly hooks: BatchHooks = {},
  ) {}

  /**
   * ONE batch in ONE transaction: fence + heartbeat, next pending items, guarded move + transitions, mark
   * items, bump counters. Either all of it commits or none of it does, so a crash at any point leaves no
   * partial batch and the `pending` items are an exact resume cursor.
   */
  async runBatch(job: ClaimedJob): Promise<BatchResult> {
    const c = this.config;
    try {
      return await withTransaction(
        this.pool,
        async (db) => {
          // (1) FENCE + HEARTBEAT: 0 rows → someone else owns the job (or it is finished) → write nothing.
          if (!(await this.jobs.fence(db, job.id, job.token, c.LEASE_SECONDS))) throw new LostLease();

          // (2) NEXT BATCH from the pending cursor. Nothing left → complete the job.
          const batch = await this.items.nextPending(db, job.id, c.BATCH_SIZE);
          if (batch.length === 0) {
            // Empty pending set means "done" only once the snapshot is complete (the runner guarantees the
            // order; this makes a wrong order fail loudly instead of completing a half-snapshotted job).
            if (!(await this.jobs.snapshotState(db, job.id)).snapshot_done) {
              throw new Error(`move phase started before the snapshot of job ${job.id} was done`);
            }
            await this.jobs.complete(db, job.id);
            this.hooks.beforeCommit?.();
            return { outcome: 'completed', moved: 0, skipped: 0 };
          }
          const ids = batch.map((b) => b.opportunity_id);

          // (3) GUARDED MOVE + TRANSITIONS: only rows whose version is unchanged since the snapshot.
          const movedIds = await this.opportunities.guardedBulkMove(db, {
            workspaceId: job.workspaceId,
            jobId: job.id,
            targetStage: job.targetStage,
            ids,
            fromStages: batch.map((b) => b.from_stage),
            expectedVersions: batch.map((b) => b.expected_version),
          });

          // (4) MARK ITEMS. The job row lock from (1) means nobody else can have touched these items.
          const marked = await this.items.markBatch(db, job.id, ids, movedIds);
          if (marked !== ids.length) {
            throw new Error(`marked ${marked} items, expected ${ids.length} (job ${job.id})`);
          }

          // (5) COMMITTED PROGRESS, same transaction: counters can never drift from the items.
          const skipped = ids.length - movedIds.length;
          await this.jobs.addCounters(db, job.id, movedIds.length, skipped);
          this.hooks.beforeCommit?.();
          return { outcome: 'progress', moved: movedIds.length, skipped };
        },
        // lock_timeout: back off instead of queueing behind interactive writes (manual moves win).
        // statement_timeout: < lease, so a slow batch can never outlive the lease it runs under.
        { lockTimeoutMs: c.BATCH_LOCK_TIMEOUT_MS, statementTimeoutMs: c.BATCH_STATEMENT_TIMEOUT_MS },
      );
    } catch (e) {
      if (e instanceof LostLease) return { outcome: 'lost_lease', moved: 0, skipped: 0 };
      throw e;
    }
  }

  /**
   * The move phase: batches until the job completes, the lease is lost, `signal` aborts (graceful shutdown),
   * or errors make us hand it back (StepLoop). Requires a finished snapshot.
   */
  async processJob(job: ClaimedJob, signal?: AbortSignal): Promise<JobOutcome> {
    const log = this.logger.child({
      jobId: job.id,
      workspaceId: job.workspaceId,
      token: job.token,
      phase: 'move',
    });
    let batch = 0;
    const outcome = await this.loop.run(
      job,
      log,
      async () => {
        const started = Date.now();
        const r = await this.runBatch(job);
        if (r.outcome === 'progress') {
          batch++;
          log.info(
            { batch, moved: r.moved, skipped: r.skipped, ms: Date.now() - started },
            'batch committed',
          );
          return 'progress';
        }
        return r.outcome === 'completed' ? 'done' : 'lost_lease';
      },
      signal,
    );
    if (outcome === 'done') {
      log.info({ batches: batch }, 'job completed');
      return 'completed';
    }
    return outcome;
  }
}
