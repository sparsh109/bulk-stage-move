import { Logger, sleep } from '@bulk/shared';
import type { BulkMoveService } from '../services/bulk-move.service';
import type { JobClaimService } from '../services/job-claim.service';
import type { SnapshotService } from '../services/snapshot.service';

export interface RunnerConfig {
  WORKER_CONCURRENCY: number;
  POLL_INTERVAL_MS: number;
}

/**
 * Runs WORKER_CONCURRENCY independent slot loops (poll → claim → snapshot phase if needed → move phase →
 * sleep when idle).
 * Global concurrency cap = replicas × slots. Aborting `signal` stops claiming; a busy slot finishes its
 * current batch, releases its lease and returns.
 */
export class BulkMoveJobRunner {
  constructor(
    private readonly claims: JobClaimService,
    private readonly snapshot: SnapshotService,
    private readonly moves: BulkMoveService,
    private readonly config: RunnerConfig,
    private readonly logger: Logger,
  ) {}

  /** Resolves once every slot has exited (only after `signal` aborts). */
  async run(signal: AbortSignal): Promise<void> {
    this.logger.info({ slots: this.config.WORKER_CONCURRENCY }, 'worker started');
    const slots = Array.from({ length: this.config.WORKER_CONCURRENCY }, (_, i) => this.slotLoop(i, signal));
    await Promise.all(slots);
    this.logger.info('drained');
  }

  private async slotLoop(slot: number, signal: AbortSignal): Promise<void> {
    while (!signal.aborted) {
      try {
        const job = await this.claims.claim();
        if (job) {
          this.logger.info(
            { slot, jobId: job.id, workspaceId: job.workspaceId, token: job.token },
            'claimed job',
          );
          // The move phase starts only on a complete snapshot (immediately 'done' if it already was).
          if ((await this.snapshot.run(job, signal)) === 'done') await this.moves.processJob(job, signal);
          continue;
        }
      } catch (err) {
        // e.g. DB unreachable: keep the slot alive and try again after the poll interval.
        this.logger.error({ err, slot }, 'slot error');
      }
      await sleep(this.config.POLL_INTERVAL_MS, signal); // ends immediately on abort
    }
  }
}
