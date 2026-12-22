import * as dotenv from 'dotenv';
import * as path from 'node:path';

dotenv.config({ path: path.resolve(__dirname, '../../../.env'), quiet: true } as dotenv.DotenvConfigOptions);

export const TEST_DATABASE_URL =
  process.env.TEST_DATABASE_URL ?? 'postgres://postgres:postgres@localhost:5432/bulk_test';
// Logical DB 2 by default: a separate keyspace from the dev DB (1) and from anything else on the server (0).
export const TEST_REDIS_URL = process.env.TEST_REDIS_URL ?? 'redis://localhost:6379/2';
export const TEST_BULL_PREFIX = 'bulk-test';

// Everything that reads config during tests must hit the test database and test Redis, never the dev ones.
process.env.DATABASE_URL = TEST_DATABASE_URL;
process.env.REDIS_URL = TEST_REDIS_URL;
process.env.BULL_PREFIX = TEST_BULL_PREFIX;
// Quiet logs in tests unless explicitly requested.
if (!process.env.TEST_LOG) process.env.LOG_LEVEL = 'silent';
