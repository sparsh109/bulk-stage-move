import { Pool, PoolClient } from 'pg';

/**
 * Runs fn inside BEGIN/COMMIT on one pooled client. Any throw → ROLLBACK and rethrow.
 * fn may return a value; to roll back without an error, throw a sentinel and catch it outside.
 */
export async function withTransaction<T>(pool: Pool, fn: (client: PoolClient) => Promise<T>): Promise<T> {
  const client = await pool.connect();
  let broken = false;
  try {
    await client.query('BEGIN');
    const result = await fn(client);
    await client.query('COMMIT');
    return result;
  } catch (e) {
    try {
      await client.query('ROLLBACK');
    } catch {
      broken = true; // connection is unusable; destroy it instead of returning it to the pool
    }
    throw e;
  } finally {
    client.release(broken);
  }
}
