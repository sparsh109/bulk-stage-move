import { ClaimedJob, Logger, PG, pgCode } from '@bulk/shared';
import type { BulkJobRepository } from '@bulk/shared/repositories';
import type { Pool } from 'pg';

export interface JobClaimConfig {
  LEASE_SECONDS: number;
  MAX_ATTEMPTS: number;
}

/** Claiming, attempt cap and fenced hand-back of jobs. The SQL (and its reasoning) is in BulkJobRepository. */
export class JobClaimService {
  constructor(
    private readonly pool: Pool,
    private readonly jobs: BulkJobRepository,
    private readonly config: JobClaimConfig,
    private readonly logger: Logger,
  ) {}

  /** Claims the next claimable job, or null when nothing is claimable. */
  async claim(): Promise<ClaimedJob | null> {
    let row;
    try {
      row = await this.jobs.claim(this.pool, this.config.LEASE_SECONDS);
    } catch (e) {
      // uq_one_running_per_ws: another claimer won the race for this workspace. Not an error.
      if (pgCode(e) === PG.UNIQUE_VIOLATION) return null;
      throw e;
    }
    if (!row) return null;
    const job: ClaimedJob = {
      id: row.id,
      workspaceId: row.workspace_id,
      targetStage: row.target_stage,
      token: row.attempt_count, // fencing token: every write by this owner must present it
    };
    // Attempt cap: a job that keeps crashing its workers is failed, not retried forever.
    if (row.attempt_count > this.config.MAX_ATTEMPTS) {
      await this.fail(job, 'max attempts exceeded');
      this.logger.error({ jobId: job.id, attempts: row.attempt_count }, 'job failed: max attempts exceeded');
      return null;
    }
    return job;
  }

  /** Fenced terminal failure: only the current owner (token) can fail the job. */
  fail(job: ClaimedJob, message: string): Promise<boolean> {
    return this.jobs.fail(this.pool, job.id, job.token, message);
  }

  /** Fenced hand-back: expire our lease now so the job is immediately re-claimable. */
  release(job: ClaimedJob): Promise<boolean> {
    return this.jobs.releaseLease(this.pool, job.id, job.token);
  }
}
