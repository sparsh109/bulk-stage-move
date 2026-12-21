import { Client } from 'pg';
import { TEST_DATABASE_URL } from './helpers/env';

// Smoke test: tooling works and the test database is reachable.
describe('smoke', () => {
  it('reaches the test database', async () => {
    const c = new Client({ connectionString: TEST_DATABASE_URL });
    await c.connect();
    const r = await c.query('SELECT 1 AS ok');
    await c.end();
    expect(r.rows[0].ok).toBe(1);
  });
});
