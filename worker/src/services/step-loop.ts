import { ClaimedJob, isTransient, Logger, pgCode, sleep } from '@bulk/shared';
import type { BulkJobRepository } from '@bulk/shared/repositories';
import type { Pool } from 'pg';
import type { JobClaimService } from './job-claim.service';

/** What one step (a snapshot chunk or a move batch, each one transaction) reports. */
export type StepOutcome = 'progress' | 'done' | 'lost_lease';
export type LoopOutcome = 'done' | 'lost_lease' | 'stopped' | 'gave_up' | 'error';

export interface StepLoopConfig {
  BATCH_PAUSE_MS: number;
  BATCH_MAX_TRANSIENT_RETRIES: number;
}

/**
 * Runs a job phase step by step until it is done, the lease is lost, `signal` aborts (graceful shutdown) or
 * errors make us hand the job back. Shared by the snapshot and move phases so both have the same pacing,
 * retry and hand-back rules. Never throws for job-level problems: the lease/attempt mechanism (another
 * claim, up to MAX_ATTEMPTS) is the retry path.
 */
export class StepLoop {
  constructor(
    private readonly pool: Pool,
    private readonly jobs: BulkJobRepository,
    private readonly claims: JobClaimService,
    private readonly config: StepLoopConfig,
  ) {}

  async run(
    job: ClaimedJob,
    log: Logger,
    step: () => Promise<StepOutcome>,
    signal?: AbortSignal,
  ): Promise<LoopOutcome> {
    let transientFailures = 0;
    for (;;) {
      if (signal?.aborted) {
        await this.release(job, log); // hand back now instead of waiting for lease expiry
        log.info('stopped, lease released');
        return 'stopped';
      }
      try {
        const outcome = await step();
        transientFailures = 0;
        if (outcome === 'lost_lease') {
          log.info('lost lease');
          return 'lost_lease';
        }
        if (outcome === 'done') return 'done';
        // Pacing: bounded write rate per job, leaves room for interactive traffic.
        if (this.config.BATCH_PAUSE_MS > 0) await sleep(this.config.BATCH_PAUSE_MS, signal);
      } catch (e) {
        if (isTransient(e)) {
          transientFailures++;
          log.warn(
            { sqlstate: pgCode(e) ?? (e as Error).message, attempt: transientFailures },
            'transient step failure',
          );
          if (transientFailures > this.config.BATCH_MAX_TRANSIENT_RETRIES) {
            await this.release(job, log); // another claim continues (attempt_count++)
            return 'gave_up';
          }
          // Exponential back-off with jitter, capped at 5 s.
          await sleep(Math.min(100 * 2 ** transientFailures, 5000) + Math.floor(Math.random() * 100), signal);
          continue;
        }
        const message = e instanceof Error ? e.message : String(e);
        log.error({ err: e }, 'step failed');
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
