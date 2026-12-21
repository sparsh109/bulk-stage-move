import { ClaimedJob, isTransient, Logger, pgCode, sleep } from '@bulk/shared';
import {
  BulkJobItemRepository,
  BulkJobRepository,
  OpportunityRepository,
  withTransaction,
} from '@bulk/shared/repositories';
import type { Pool } from 'pg';
import type { JobClaimService } from './job-claim.service';

export interface BulkMoveConfig {
  BATCH_SIZE: number;
  BATCH_PAUSE_MS: number;
  LEASE_SECONDS: number;
  BATCH_LOCK_TIMEOUT_MS: number;
  BATCH_STATEMENT_TIMEOUT_MS: number;
  BATCH_MAX_TRANSIENT_RETRIES: number;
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
    private readonly claims: JobClaimService,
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
   * Drives one claimed job until it completes, the lease is lost, `signal` aborts (graceful shutdown), or
   * errors make us hand it back. Never throws for job-level problems: the lease/attempt mechanism (another
   * claim, up to MAX_ATTEMPTS) is the retry path.
   */
  async processJob(job: ClaimedJob, signal?: AbortSignal): Promise<JobOutcome> {
    const log = this.logger.child({ jobId: job.id, workspaceId: job.workspaceId, token: job.token });
    let transientFailures = 0;
    let batch = 0;

    for (;;) {
      if (signal?.aborted) {
        await this.release(job, log); // hand back now instead of waiting for lease expiry
        log.info({ batches: batch }, 'stopped, lease released');
        return 'stopped';
      }
      const started = Date.now();
      try {
        const r = await this.runBatch(job);
        transientFailures = 0;
        if (r.outcome === 'lost_lease') {
          log.info('lost lease');
          return 'lost_lease';
        }
        if (r.outcome === 'completed') {
          log.info({ batches: batch }, 'job completed');
          return 'completed';
        }
        batch++;
        log.info({ batch, moved: r.moved, skipped: r.skipped, ms: Date.now() - started }, 'batch committed');
        // Pacing: bounded write rate per job, leaves room for interactive traffic.
        if (this.config.BATCH_PAUSE_MS > 0) await sleep(this.config.BATCH_PAUSE_MS, signal);
      } catch (e) {
        if (isTransient(e)) {
          transientFailures++;
          const code = pgCode(e) ?? (e as Error).message;
          log.warn({ sqlstate: code, attempt: transientFailures }, 'transient batch failure');
          if (transientFailures > this.config.BATCH_MAX_TRANSIENT_RETRIES) {
            await this.release(job, log); // another claim continues (attempt_count++)
            return 'gave_up';
          }
          // Exponential back-off with jitter, capped at 5 s.
          await sleep(Math.min(100 * 2 ** transientFailures, 5000) + Math.floor(Math.random() * 100), signal);
          continue;
        }
        const message = e instanceof Error ? e.message : String(e);
        log.error({ err: e }, 'batch failed');
        try {
          await this.jobs.recordError(this.pool, job.id, job.token, message); // fenced
        } catch {
          /* best effort */
        }
        await this.release(job, log); // re-claimed up to MAX_ATTEMPTS, then failed by the claim
        return 'error';
      }
    }
  }

  private async release(job: ClaimedJob, log: Logger): Promise<void> {
    try {
      await this.claims.release(job);
      log.info('lease released');
    } catch (err) {
      // DB unreachable: the lease simply expires on its own (<= LEASE_SECONDS).
      log.warn({ err }, 'release lease failed');
    }
  }
}
