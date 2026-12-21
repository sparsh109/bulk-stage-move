import * as dotenv from 'dotenv';
import * as path from 'node:path';

dotenv.config({ path: path.resolve(__dirname, '../../../.env'), quiet: true } as dotenv.DotenvConfigOptions);

export const TEST_DATABASE_URL =
  process.env.TEST_DATABASE_URL ?? 'postgres://postgres:postgres@localhost:5432/bulk_test';

// Everything that reads config during tests must hit the test database, never `bulk`.
process.env.DATABASE_URL = TEST_DATABASE_URL;
// Quiet logs in tests unless explicitly requested.
if (!process.env.TEST_LOG) process.env.LOG_LEVEL = 'silent';
