import { Client } from 'pg';
import { TEST_DATABASE_URL } from './env';

export default async function globalSetup(): Promise<void> {
  const client = new Client({ connectionString: TEST_DATABASE_URL });
  await client.connect();
  await client.query('SELECT 1');
  await client.end();
}
