import type { ClaimedJob, Logger } from '@bulk/shared';
import { parseBulkMovePayload } from '@bulk/shared/messaging';
import { DelayedError } from 'bullmq';
import type { BulkMoveService } from '../services/bulk-move.service';
import type { JobClaimService } from '../services/job-claim.service';
import type { SnapshotService } from '../services/snapshot.service';

export interface ProcessorConfig {
  BLOCKED_RETRY_DELAY_MS: number;
  LEASE_RECHECK_DELAY_MS: number;
}

/** The parts of a BullMQ Job the processor uses. */
export interface QueueMessage {
  id?: string;
  data: unknown;
  attemptsStarted?: number;
  moveToDelayed(timestamp: number, token?: string): Promise<void>;
}

/** How a message ended (the BullMQ return value; also logged). Re-checks throw DelayedError instead. */
export type ProcessOutcome = 'completed' | 'not_found' | 'terminal' | 'invalid' | 'failed' | 'lost_lease';

/** Back-off between attempts after an error: 1 s, 2 s, 4 s … capped at 60 s. */
export const errorBackoffMs = (attempt: number) => Math.min(1000 * 2 ** Math.max(0, attempt - 1), 60_000);

/**
 * Handles one BullMQ message (spec §2.4). The message only says "this bulk job exists": ownership comes from the
 * Postgres claim (lease + fencing token), so a duplicated, late or redelivered message is always safe.
 * The whole job runs INSIDE this call, so BullMQ keeps renewing the message lock while we work; a dead worker
 * stops renewing it and BullMQ redelivers the message.
 */
export class BulkMoveProcessor {
  constructor(
    private readonly claims: JobClaimService,
    private readonly snapshot: SnapshotService,
    private readonly moves: BulkMoveService,
    private readonly config: ProcessorConfig,
    private readonly logger: Logger,
  ) {}

  async process(
    message: QueueMessage,
    token: string | undefined,
    signal: AbortSignal,
  ): Promise<ProcessOutcome> {
    let jobId: string;
    try {
      jobId = parseBulkMovePayload(message.data).bulkJobId;
    } catch (err) {
      // A message we cannot read: retrying cannot fix it. Drop it (Postgres still has any real job: the sweep).
      this.logger.error({ err, messageId: message.id }, 'invalid queue message; dropped');
      return 'invalid';
    }
    const log = this.logger.child({ jobId });

    // Shutdown already started: do not claim anything new; hand the message straight back.
    if (signal.aborted) return this.defer(message, token, 0, 'shutdown before claim', log);

    let claim;
    try {
      claim = await this.claims.claimById(jobId);
    } catch (err) {
      // e.g. database unreachable: keep the message and try again later.
      const delay = errorBackoffMs(message.attemptsStarted ?? 1);
      log.error({ err, delayMs: delay }, 'claim failed');
      return this.defer(message, token, delay, 'claim error', log);
    }

    switch (claim.kind) {
      case 'not_found':
        // Deleted, or a message from another environment: nothing to do.
        log.warn('message for an unknown bulk job; dropped');
        return 'not_found';
      case 'terminal':
        // Completed or failed already (e.g. a duplicate dispatch arriving late): nothing to do.
        return 'terminal';
      case 'attempts_exceeded':
        // JobClaimService has just failed the job (fenced) and logged it; nothing left to retry.
        return 'failed';
      case 'blocked':
        // Another job of this workspace is running (one running job per workspace). Re-check later. A delayed
        // message does not consume a BullMQ attempt, and no DB attempt was taken either.
        return this.defer(message, token, this.config.BLOCKED_RETRY_DELAY_MS, 'blocked', log, {
          blockedBy: claim.blockedBy,
        });
      case 'lease_live':
        // Usually a redelivery after a worker crash, before the dead worker's DB lease expired. The lease is
        // never stolen: re-check until it expires, then the claim succeeds with a new token.
        return this.defer(message, token, this.config.LEASE_RECHECK_DELAY_MS, 'lease live', log);
      case 'claimed':
        return this.run(claim.job, message, token, signal);
    }
  }

  private async run(
    job: ClaimedJob,
    message: QueueMessage,
    token: string | undefined,
    signal: AbortSignal,
  ): Promise<ProcessOutcome> {
    const log = this.logger.child({ jobId: job.id, workspaceId: job.workspaceId, token: job.token });
    log.info('claimed job');
    // The move phase starts only on a complete snapshot (immediately 'done' if it already was).
    const snap = await this.snapshot.run(job, signal);
    const outcome = snap === 'done' ? await this.moves.processJob(job, signal) : snap;

    switch (outcome) {
      case 'completed':
        return 'completed';
      case 'lost_lease':
        // The fence returned 0 rows: another owner holds the DB lease and will finish the job. Our message is
        // done; theirs is the one that matters.
        return 'lost_lease';
      case 'stopped':
        // Graceful shutdown: StepLoop finished the current transaction and released the lease. Re-queue now so
        // another worker continues at once instead of waiting for the lease to expire.
        return this.defer(message, token, 0, 'shutdown', log);
      case 'gave_up':
      case 'error':
        // Error recorded and lease released by StepLoop. Retry with back-off; each retry is a new DB claim
        // (attempt_count + 1), so after MAX_ATTEMPTS the claim fails the job for good.
        return this.defer(message, token, errorBackoffMs(job.token), outcome, log);
    }
  }

  /** Re-queue the message for later without consuming a BullMQ attempt (moveToDelayed + DelayedError). */
  private async defer(
    message: QueueMessage,
    token: string | undefined,
    delayMs: number,
    reason: string,
    log: Logger,
    extra: object = {},
  ): Promise<never> {
    await message.moveToDelayed(Date.now() + delayMs, token);
    log.debug({ reason, delayMs, ...extra }, 'message delayed');
    throw new DelayedError(reason);
  }
}
