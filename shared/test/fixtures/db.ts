import { Pool } from 'pg';
import { createPool } from '../../src/repositories/db';
import { TEST_DATABASE_URL } from './env';

let pool: Pool | undefined;

/** One shared pool per spec file for direct SQL setup and assertions (same type parsers as the app). */
export function testPool(): Pool {
  if (!pool) pool = createPool({ connectionString: TEST_DATABASE_URL, max: 10, applicationName: 'test' });
  return pool;
}

export async function closeTestPool(): Promise<void> {
  if (pool) await pool.end();
  pool = undefined;
}

/** Every test starts from empty tables (schema_migrations is kept). */
export async function resetDb(): Promise<void> {
  await testPool().query(
    `TRUNCATE opportunity_transitions, bulk_job_items, bulk_jobs, opportunities, workspaces
     RESTART IDENTITY CASCADE`,
  );
}
