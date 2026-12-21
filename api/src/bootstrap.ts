import { createLogger, Logger } from '@bulk/shared';
import {
  BulkJobItemRepository,
  BulkJobRepository,
  createPool,
  OpportunityRepository,
  TransitionRepository,
  WorkspaceRepository,
} from '@bulk/shared/repositories';
import type { Express } from 'express';
import type { Pool } from 'pg';
import { HttpApp } from './app';
import { ApiConfig, loadApiConfig } from './config/env';
import { ApiLifecycle } from './lifecycle';
import { shutdownMiddleware } from './middlewares/shutdown.middleware';
import { BulkJobController } from './controllers/bulk-job.controller';
import { OpportunityController } from './controllers/opportunity.controller';
import { BulkJobService } from './services/bulk-job.service';
import { OpportunityService } from './services/opportunity.service';

export interface ApiDeps {
  config: ApiConfig;
  logger: Logger;
  pool: Pool;
  /** Called with the exit code when shutdown completes (process.exit in production). */
  exit?: (code: number) => void;
}

/** Composition root: the only place the api's classes are instantiated (tests reuse it). */
export function createApi({ config, logger, pool, exit = (code) => process.exit(code) }: ApiDeps): {
  app: Express;
  lifecycle: ApiLifecycle;
} {
  const lifecycle = new ApiLifecycle({ logger, pool, config, exit });
  const workspaces = new WorkspaceRepository();
  const opportunityService = new OpportunityService(
    pool,
    new OpportunityRepository(),
    new TransitionRepository(),
    logger.child({ component: 'opportunity-service' }),
  );
  const bulkJobService = new BulkJobService(
    pool,
    new BulkJobRepository(),
    new BulkJobItemRepository(),
    config,
    logger.child({ component: 'bulk-job-service' }),
  );
  const app = new HttpApp({
    logger,
    db: pool,
    workspaces,
    opportunityController: new OpportunityController(opportunityService),
    bulkJobController: new BulkJobController(bulkJobService),
    gate: shutdownMiddleware(lifecycle),
    isReady: () => lifecycle.isReady(),
  }).build();
  return { app, lifecycle };
}

function main(): void {
  const config = loadApiConfig();
  const logger = createLogger({ service: 'api', level: config.LOG_LEVEL, pretty: config.LOG_PRETTY });
  const pool = createPool({
    connectionString: config.DATABASE_URL,
    max: config.API_DB_POOL_MAX,
    applicationName: 'bulk-api',
    onIdleError: (err) => logger.warn({ err }, 'idle database client error'),
  });
  const { app, lifecycle } = createApi({ config, logger, pool });
  const server = app.listen(config.PORT, () => logger.info({ port: config.PORT }, 'api listening'));
  lifecycle.attach(server);

  let interrupts = 0;
  process.on('SIGTERM', () => void lifecycle.shutdown({ reason: 'SIGTERM' }));
  process.on('SIGINT', () => {
    // A second Ctrl-C in dev forces the exit.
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
