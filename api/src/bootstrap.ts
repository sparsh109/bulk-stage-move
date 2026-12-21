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
import { BulkJobController } from './controllers/bulk-job.controller';
import { OpportunityController } from './controllers/opportunity.controller';
import { BulkJobService } from './services/bulk-job.service';
import { OpportunityService } from './services/opportunity.service';

export interface ApiDeps {
  config: ApiConfig;
  logger: Logger;
  pool: Pool;
}

/** Composition root: the only place the api's classes are instantiated (tests reuse it). */
export function createApi({ config, logger, pool }: ApiDeps): { app: Express } {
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
  }).build();
  return { app };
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
  const { app } = createApi({ config, logger, pool });
  const server = app.listen(config.PORT, () => logger.info({ port: config.PORT }, 'api listening'));

  const stop = (signal: string) => {
    logger.info({ signal }, 'shutdown_started');
    server.close(() => {
      void pool.end().then(() => {
        logger.info('exit');
        process.exit(0);
      });
    });
  };
  process.once('SIGTERM', () => stop('SIGTERM'));
  process.once('SIGINT', () => stop('SIGINT'));
}

if (require.main === module) main();
