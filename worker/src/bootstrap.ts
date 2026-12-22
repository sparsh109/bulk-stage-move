import { createLogger, Logger } from '@bulk/shared';
import { BulkJobDispatcher, createBulkQueue, createRedisConnection } from '@bulk/shared/messaging';
import {
  AdvisoryLockRepository,
  BulkJobItemRepository,
  BulkJobRepository,
  createPool,
  OpportunityRepository,
} from '@bulk/shared/repositories';
import type { Pool } from 'pg';
import { loadWorkerConfig, WorkerConfig } from './config/env';
import { BulkMoveProcessor } from './jobs/bulk-move.processor';
import { BulkQueueConsumer } from './jobs/bulk-queue.consumer';
import { WorkerLifecycle } from './lifecycle';
import { BatchHooks, BulkMoveService } from './services/bulk-move.service';
import { SnapshotHooks, SnapshotService } from './services/snapshot.service';
import { SweepDispatcher, SweepService } from './services/sweep.service';
import { StepLoop } from './services/step-loop';
import { JobClaimService } from './services/job-claim.service';
import { createCrashHook } from './utils/crash-hook';

export interface WorkerDeps {
  config: WorkerConfig;
  logger: Logger;
  pool: Pool;
  hooks?: { batch?: BatchHooks; snapshot?: SnapshotHooks };
}

/** Composition root: the only place the worker's classes are instantiated (tests reuse it). */
export function createWorker({ config, logger, pool, hooks = {} }: WorkerDeps) {
  const jobs = new BulkJobRepository();
  const items = new BulkJobItemRepository();
  const opportunities = new OpportunityRepository();
  const claims = new JobClaimService(pool, jobs, config, logger.child({ component: 'claim' }));
  const loop = new StepLoop(pool, jobs, claims, config);
  const snapshot = new SnapshotService(
    pool,
    jobs,
    items,
    opportunities,
    loop,
    config,
    logger,
    hooks.snapshot,
  );
  const moves = new BulkMoveService(pool, jobs, items, opportunities, loop, config, logger, hooks.batch);
  const processor = new BulkMoveProcessor(claims, snapshot, moves, config, logger);
  return { claims, snapshot, moves, processor };
}

/** The leader sweep. Its advisory lock lives on its own connection, outside the slots' pool. */
export function createSweep({
  config,
  logger,
  dispatcher,
}: {
  config: WorkerConfig;
  logger: Logger;
  dispatcher: SweepDispatcher;
}): SweepService {
  return new SweepService(
    () => AdvisoryLockRepository.connect(config.DATABASE_URL, 'bulk-worker-sweep'),
    new AdvisoryLockRepository(),
    new BulkJobRepository(),
    dispatcher,
    config,
    logger.child({ component: 'sweep' }),
  );
}

function main(): void {
  let config: WorkerConfig;
  const bootLogger = createLogger({ service: 'worker' });
  try {
    config = loadWorkerConfig(); // fail fast, e.g. statement timeout >= lease
  } catch (err) {
    bootLogger.fatal({ err }, 'invalid worker config');
    process.exit(1);
  }
  const logger = createLogger({ service: 'worker', level: config.LOG_LEVEL, pretty: config.LOG_PRETTY });
  const pool = createPool({
    connectionString: config.DATABASE_URL,
    max: config.WORKER_DB_POOL_MAX,
    applicationName: 'bulk-worker',
    onIdleError: (err) => logger.warn({ err }, 'idle database client error'),
  });
  const hooks = {
    batch: { beforeCommit: createCrashHook(config.CRASH_AFTER_BATCHES, logger, 'batch') },
    snapshot: {
      beforeCommit: createCrashHook(config.CRASH_DURING_SNAPSHOT_AFTER_CHUNKS, logger, 'snapshot chunk'),
    },
  };
  const { processor } = createWorker({ config, logger, pool, hooks });
  // The sweep dispatches like the API does: a producer connection without an offline queue.
  const producer = createRedisConnection(config.REDIS_URL, 'producer');
  const queue = createBulkQueue(producer, config.BULL_PREFIX);
  queue.on('error', (err) => logger.warn({ err }, 'redis queue error'));
  const sweep = createSweep({
    config,
    logger,
    dispatcher: new BulkJobDispatcher(queue, config.DISPATCH_TIMEOUT_MS),
  });
  const consumer = new BulkQueueConsumer(processor, config, logger, [sweep], async () => {
    await queue.close();
    await producer.quit();
  });
  const lifecycle = new WorkerLifecycle({
    runner: consumer,
    pool,
    logger,
    config,
    exit: (code) => process.exit(code),
  });
  lifecycle.start();

  // Graceful stop exits 0, so `docker compose stop` reports a clean stop.
  let interrupts = 0;
  process.on('SIGTERM', () => void lifecycle.shutdown({ reason: 'SIGTERM' }));
  process.on('SIGINT', () => {
    // A second Ctrl-C in dev forces the exit (leases expire and are re-claimed).
    if (++interrupts > 1) {
      logger.error('second SIGINT: forced exit');
      process.exit(1);
    }
    void lifecycle.shutdown({ reason: 'SIGINT' });
  });
  const fatal = (kind: string) => (err: unknown) => {
    logger.fatal({ err }, kind);
    void lifecycle.shutdown({ reason: kind, fatal: true });
  };
  process.on('unhandledRejection', fatal('unhandledRejection'));
  process.on('uncaughtException', fatal('uncaughtException'));
}

if (require.main === module) main();
