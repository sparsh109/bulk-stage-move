import type { Logger } from '@bulk/shared';
import { BULK_QUEUE, createRedisConnection } from '@bulk/shared/messaging';
import { Worker } from 'bullmq';
import type { BulkMoveProcessor } from './bulk-move.processor';

export interface ConsumerConfig {
  REDIS_URL: string;
  BULL_PREFIX: string;
  WORKER_CONCURRENCY: number;
  BULLMQ_LOCK_MS: number;
  BULLMQ_STALLED_INTERVAL_MS: number;
  BULLMQ_MAX_STALLED: number;
}

/** Something that runs next to the consumer until shutdown (the sweep). */
export interface Companion {
  run(signal: AbortSignal): Promise<void>;
}

/**
 * Receives bulk-job messages from BullMQ and hands each to the processor. Replaces the polling slot loops:
 * `concurrency` is the number of slots and the backpressure (never more jobs in flight than slots), and an idle
 * worker blocks on Redis instead of polling Postgres.
 * Exposes `run(signal)`, the contract WorkerLifecycle drives: resolves after `signal` aborts and every active
 * processor has returned.
 */
export class BulkQueueConsumer {
  constructor(
    private readonly processor: BulkMoveProcessor,
    private readonly config: ConsumerConfig,
    private readonly logger: Logger,
    private readonly companions: Companion[] = [],
    /** Last step of shutdown, after the worker and companions stopped (e.g. close the sweep's queue). */
    private readonly onClosed: () => Promise<void> = async () => undefined,
  ) {}

  async run(signal: AbortSignal): Promise<void> {
    const c = this.config;
    // maxRetriesPerRequest: null (BullMQ requirement): commands wait for a reconnect, so a Redis restart pauses
    // the worker instead of crashing it.
    const connection = createRedisConnection(c.REDIS_URL, 'worker');
    const worker = new Worker(BULK_QUEUE, (job, token) => this.processor.process(job, token, signal), {
      connection,
      prefix: c.BULL_PREFIX,
      concurrency: c.WORKER_CONCURRENCY,
      // The lock is renewed every lockDuration / 2 while a processor runs. A dead worker stops renewing; the
      // stalled check (every stalledInterval) then moves its message back to wait for another worker.
      lockDuration: c.BULLMQ_LOCK_MS,
      stalledInterval: c.BULLMQ_STALLED_INTERVAL_MS,
      // High on purpose: the real retry cap is the DB attempt_count (MAX_ATTEMPTS). If BullMQ does give up,
      // the message is removed and the sweep re-dispatches the job from Postgres.
      maxStalledCount: c.BULLMQ_MAX_STALLED,
    });
    worker.on('error', (err) => this.logger.error({ err }, 'queue worker error'));
    // Only unexpected throws land here: every expected outcome returns or re-queues (DelayedError).
    worker.on('failed', (job, err) => this.logger.error({ err, messageId: job?.id }, 'queue message failed'));
    this.logger.info({ slots: c.WORKER_CONCURRENCY, queue: BULK_QUEUE }, 'worker started');

    const companions = this.companions.map((x) => x.run(signal));
    await new Promise<void>((resolve) => {
      if (signal.aborted) return resolve();
      signal.addEventListener('abort', () => resolve(), { once: true });
    });

    // Shutdown: stop fetching; active processors see the aborted signal, finish their current transaction,
    // release the lease and re-queue their message; close() waits for them.
    await worker.close();
    await Promise.all(companions);
    await connection.quit().catch(() => connection.disconnect());
    await this.onClosed().catch((err) => this.logger.warn({ err }, 'closing queue resources failed'));
    this.logger.info('drained');
  }
}
