import { TEST_DATABASE_URL } from '@bulk/shared/fixtures';
import { Client } from 'pg';

// Smoke: the scripts package's tooling works and the test database is reachable.
it('scripts: reaches the test database', async () => {
  const c = new Client({ connectionString: TEST_DATABASE_URL });
  await c.connect();
  const r = await c.query('SELECT 1 AS ok');
  await c.end();
  expect(r.rows[0].ok).toBe(1);
});
