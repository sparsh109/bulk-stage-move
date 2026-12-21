import * as dotenv from 'dotenv';

dotenv.config({ quiet: true } as dotenv.DotenvConfigOptions);

export const TEST_DATABASE_URL =
  process.env.TEST_DATABASE_URL ?? 'postgres://postgres:postgres@localhost:5432/bulk_test';

// Everything that reads config during tests must hit the test database, never `bulk`.
process.env.DATABASE_URL = TEST_DATABASE_URL;
