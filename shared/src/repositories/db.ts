import { Client, Pool, PoolClient, types } from 'pg';

// Return numeric (OID 1700) as string: money must never pass through a JS float.
types.setTypeParser(1700, (v) => v);
// Return int8/bigint (OID 20) as JS number: versions and counts stay far below 2^53.
types.setTypeParser(20, (v) => Number(v));

/** Anything that can run a query: the pool (autocommit) or a client inside a transaction. */
export type Queryable = Pool | PoolClient | Client;

export interface PoolOptions {
  connectionString: string;
  max: number;
  applicationName: string;
  /** Called when an IDLE client errors (e.g. server restart); the pool discards it. */
  onIdleError?: (e: Error) => void;
}

export function createPool(opts: PoolOptions): Pool {
  const pool = new Pool({
    connectionString: opts.connectionString,
    max: opts.max,
    application_name: opts.applicationName,
  });
  // Without a listener an idle-client error would crash the process.
  pool.on('error', (e) => opts.onIdleError?.(e));
  return pool;
}

export interface TxOptions {
  statementTimeoutMs?: number;
  lockTimeoutMs?: number;
}

/** SET LOCAL takes no bind parameters, so values are interpolated — only after this check. */
function assertTimeout(name: string, v: number): void {
  if (!Number.isInteger(v) || v <= 0) throw new Error(`${name} must be a positive integer, got ${v}`);
}

/**
 * BEGIN → optional SET LOCAL timeouts → fn(client) → COMMIT. Any throw → ROLLBACK and rethrow.
 * The client is always released; a client whose ROLLBACK failed is destroyed, not reused.
 */
export async function withTransaction<T>(
  pool: Pool,
  fn: (client: PoolClient) => Promise<T>,
  opts: TxOptions = {},
): Promise<T> {
  if (opts.statementTimeoutMs !== undefined) assertTimeout('statementTimeoutMs', opts.statementTimeoutMs);
  if (opts.lockTimeoutMs !== undefined) assertTimeout('lockTimeoutMs', opts.lockTimeoutMs);
  const client = await pool.connect();
  let broken = false;
  try {
    await client.query('BEGIN');
    // lock_timeout: back off instead of queueing behind interactive writes.
    if (opts.lockTimeoutMs !== undefined)
      await client.query(`SET LOCAL lock_timeout = '${opts.lockTimeoutMs}ms'`);
    // statement_timeout: bounds every statement of this transaction.
    if (opts.statementTimeoutMs !== undefined) {
      await client.query(`SET LOCAL statement_timeout = '${opts.statementTimeoutMs}ms'`);
    }
    const result = await fn(client);
    await client.query('COMMIT');
    return result;
  } catch (e) {
    try {
      await client.query('ROLLBACK');
    } catch {
      broken = true;
    }
    throw e;
  } finally {
    client.release(broken);
  }
}
