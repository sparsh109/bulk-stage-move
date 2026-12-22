import { createLogger, Logger } from '@bulk/shared';
import { testPool, testQueue } from '@bulk/shared/fixtures';
import { BulkJobDispatcher } from '@bulk/shared/messaging';
import type { Express } from 'express';
import { createApi } from '../../src/bootstrap';
import { ApiConfig, loadApiConfig } from '../../src/config/env';
import type { JobDispatcher } from '../../src/services/bulk-job.service';

/**
 * The real Express app (same wiring as production) on the shared test pool, with config overrides. Submits
 * dispatch to the test queue unless a dispatcher is given.
 */
export function buildTestApp(
  overrides: Partial<ApiConfig> = {},
  deps: { dispatcher?: JobDispatcher; logger?: Logger } = {},
): Express {
  const config = { ...loadApiConfig(process.env), ...overrides };
  const logger = deps.logger ?? createLogger({ service: 'api', level: config.LOG_LEVEL });
  const dispatcher = deps.dispatcher ?? new BulkJobDispatcher(testQueue(), config.DISPATCH_TIMEOUT_MS);
  return createApi({ config, logger, pool: testPool(), dispatcher }).app;
}
