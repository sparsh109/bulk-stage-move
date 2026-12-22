import { ClaimedJob, createLogger, Logger } from '@bulk/shared';
import { testPool } from '@bulk/shared/fixtures';
import pino from 'pino';
import { BatchHooks } from '../../src/services/bulk-move.service';
import { SnapshotHooks } from '../../src/services/snapshot.service';
import { createWorker } from '../../src/bootstrap';
import { BulkQueueConsumer } from '../../src/jobs/bulk-queue.consumer';
import { loadWorkerConfig, WorkerConfig } from '../../src/config/env';

/** Worker config for tests: small, fast, deterministic. */
export function workerCfg(overrides: Partial<WorkerConfig> = {}): WorkerConfig {
  return {
    ...loadWorkerConfig(process.env),
    BATCH_SIZE: 100,
    BATCH_PAUSE_MS: 0,
    LEASE_SECONDS: 2,
    BATCH_STATEMENT_TIMEOUT_MS: 1500,
    BATCH_LOCK_TIMEOUT_MS: 500,
    POLL_INTERVAL_MS: 50,
    // Fast BullMQ timings so redelivery and re-checks happen within a test.
    BULLMQ_LOCK_MS: 2000,
    BULLMQ_STALLED_INTERVAL_MS: 1000,
    BLOCKED_RETRY_DELAY_MS: 200,
    LEASE_RECHECK_DELAY_MS: 200,
    ...overrides,
  };
}

export const silentLogger = (): Logger => createLogger({ service: 'worker', level: 'silent' });

/** A pino logger whose JSON lines are parsed and handed to `onLine` synchronously. */
export function captureLogger(onLine: (line: Record<string, unknown>) => void = () => undefined): {
  logger: Logger;
  lines: Record<string, unknown>[];
} {
  const lines: Record<string, unknown>[] = [];
  const logger = pino(
    { level: 'debug' },
    {
      write(s: string) {
        const line = JSON.parse(s) as Record<string, unknown>;
        lines.push(line);
        onLine(line);
      },
    },
  );
  return { logger, lines };
}

/** The real worker services (same wiring as production) on the shared test pool. */
export function workerServices(cfg: WorkerConfig = workerCfg(), logger: Logger = silentLogger()) {
  return createWorker({ config: cfg, logger, pool: testPool() });
}

/** Drives a claimed job: snapshot phase (if needed), then runBatch until it completes (or the lease is lost). */
export async function runToCompletion(
  job: ClaimedJob,
  cfg: WorkerConfig = workerCfg(),
): Promise<'completed' | 'lost_lease'> {
  const { moves, snapshot } = workerServices(cfg);
  const s = await snapshot.run(job);
  if (s === 'lost_lease') return s;
  if (s !== 'done') throw new Error(`runToCompletion: snapshot ended with ${s}`);
  for (let i = 0; i < 100_000; i++) {
    const r = await moves.runBatch(job);
    if (r.outcome !== 'progress') return r.outcome;
  }
  throw new Error('runToCompletion: too many batches');
}

/**
 * Claims ONE specific job, as the BullMQ processor does for each message (the only way a worker claims a job).
 * Returns the claimed job, or null when it was not claimed (blocked, live lease, terminal, attempts exceeded).
 */
export async function claimById(id: string, cfg: WorkerConfig = workerCfg()): Promise<ClaimedJob | null> {
  const r = await workerServices(cfg).claims.claimById(id);
  return r.kind === 'claimed' ? r.job : null;
}

export interface RunningConsumer {
  /** Graceful stop: abort (current transaction commits, lease released, message re-queued), then close. */
  stop(): Promise<void>;
}

/** The real BullMQ consumer (same wiring as production) in this process, on the test pool and test queue. */
export function startConsumer(
  cfg: WorkerConfig = workerCfg(),
  opts: { logger?: Logger; hooks?: { batch?: BatchHooks; snapshot?: SnapshotHooks } } = {},
): RunningConsumer {
  const logger = opts.logger ?? silentLogger();
  const { processor } = createWorker({ config: cfg, logger, pool: testPool(), hooks: opts.hooks });
  const consumer = new BulkQueueConsumer(processor, cfg, logger);
  const controller = new AbortController();
  const running = consumer.run(controller.signal);
  return {
    stop: async () => {
      controller.abort();
      await running;
    },
  };
}
