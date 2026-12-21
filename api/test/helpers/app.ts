import { createLogger } from '@bulk/shared';
import { testPool } from '@bulk/shared/fixtures';
import type { Express } from 'express';
import { createApi } from '../../src/bootstrap';
import { ApiConfig, loadApiConfig } from '../../src/config/env';

/** The real Express app (same wiring as production) on the shared test pool, with config overrides. */
export function buildTestApp(overrides: Partial<ApiConfig> = {}): Express {
  const config = { ...loadApiConfig(process.env), ...overrides };
  const logger = createLogger({ service: 'api', level: config.LOG_LEVEL });
  return createApi({ config, logger, pool: testPool() }).app;
}
