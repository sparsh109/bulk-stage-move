import { Client } from 'pg';
import { TEST_DATABASE_URL } from './env';

export default async function globalSetup(): Promise<void> {
  const c = new Client({ connectionString: TEST_DATABASE_URL });
  await c.connect();
  await c.query('SELECT 1');
  await c.end();
}
