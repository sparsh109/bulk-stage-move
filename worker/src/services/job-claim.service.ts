import { ClaimedJob, Logger, PG, pgCode } from '@bulk/shared';
import type { BulkJobRepository, ClaimedRow } from '@bulk/shared/repositories';
import type { Pool } from 'pg';

/** The outcome of claiming the job a message names. Only 'claimed' grants ownership. */
export type ClaimResult =
  | { kind: 'claimed'; job: ClaimedJob }
  | { kind: 'not_found' }
  | { kind: 'terminal'; status: 'completed' | 'failed' }
  /** Another job of the workspace is running (one running job per workspace). blockedBy: null after a lost race. */
  | { kind: 'blocked'; blockedBy: string | null }
  /** Another owner holds the job: a live lease, or its row is locked by the owner's in-flight transaction. */
  | { kind: 'lease_live' }
  /** The claim went past MAX_ATTEMPTS: the job has just been failed. */
  | { kind: 'attempts_exceeded'; attempts: number };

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

  /** Claims the next claimable job, or null when nothing is claimable. (Polling dispatch; removed later.) */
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
    const r = await this.own(row);
    return r.kind === 'claimed' ? r.job : null;
  }

  /**
   * Claims the job a message names. Postgres alone decides: a message never grants ownership. When the job
   * cannot be claimed, a second read says why, so the processor can drop the message or re-check later. The two
   * statements are not atomic; a state change in between only makes the processor re-check once more.
   */
  async claimById(id: string): Promise<ClaimResult> {
    let row: ClaimedRow | null;
    try {
      row = await this.jobs.claimById(this.pool, id, this.config.LEASE_SECONDS);
    } catch (e) {
      // uq_one_running_per_ws: a concurrent claim of ANOTHER job of this workspace won. Not an error.
      if (pgCode(e) === PG.UNIQUE_VIOLATION) return { kind: 'blocked', blockedBy: null };
      throw e;
    }
    if (row) return this.own(row);

    const st = await this.jobs.dispatchState(this.pool, id);
    if (!st) return { kind: 'not_found' };
    if (st.status === 'completed' || st.status === 'failed') return { kind: 'terminal', status: st.status };
    if (st.status === 'queued') return { kind: 'blocked', blockedBy: st.blocked_by };
    // processing: a live lease, or an expired one whose row is still locked by the old owner's last transaction.
    return { kind: 'lease_live' };
  }

  /** A row we just claimed: apply the attempt cap, else it is ours with the new fencing token. */
  private async own(row: ClaimedRow): Promise<ClaimResult> {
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
      return { kind: 'attempts_exceeded', attempts: row.attempt_count };
    }
    return { kind: 'claimed', job };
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
