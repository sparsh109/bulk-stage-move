import { createLogger, Logger } from '@bulk/shared';
import {
  BulkJobItemRepository,
  BulkJobRepository,
  createPool,
  OpportunityRepository,
} from '@bulk/shared/repositories';
import type { Pool } from 'pg';
import { loadWorkerConfig, WorkerConfig } from './config/env';
import { BulkMoveJobRunner } from './jobs/bulk-move.jobs';
import { BatchHooks, BulkMoveService } from './services/bulk-move.service';
import { JobClaimService } from './services/job-claim.service';
import { createCrashHook } from './utils/crash-hook';

export interface WorkerDeps {
  config: WorkerConfig;
  logger: Logger;
  pool: Pool;
  hooks?: BatchHooks;
}

/** Composition root: the only place the worker's classes are instantiated (tests reuse it). */
export function createWorker({ config, logger, pool, hooks }: WorkerDeps) {
  const jobs = new BulkJobRepository();
  const claims = new JobClaimService(pool, jobs, config, logger.child({ component: 'claim' }));
  const moves = new BulkMoveService(
    pool,
    jobs,
    new BulkJobItemRepository(),
    new OpportunityRepository(),
    claims,
    config,
    logger,
    hooks,
  );
  const runner = new BulkMoveJobRunner(claims, moves, config, logger);
  return { claims, moves, runner };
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
  const hooks = { beforeCommit: createCrashHook(config.CRASH_AFTER_BATCHES, logger) };
  const { runner } = createWorker({ config, logger, pool, hooks });

  const controller = new AbortController();
  const running = runner.run(controller.signal);
  // Graceful stop: slots finish their current batch and release their leases; exit 0 so
  // `docker compose stop` reports a clean stop.
  const stop = (signal: string) => {
    if (controller.signal.aborted) return;
    logger.info({ signal }, 'shutdown_started');
    controller.abort();
    void running
      .then(() => pool.end())
      .then(() => {
        logger.info({ code: 0 }, 'exit');
        process.exit(0);
      });
  };
  process.on('SIGTERM', () => stop('SIGTERM'));
  process.on('SIGINT', () => stop('SIGINT'));
}

if (require.main === module) main();
