import { Pool, types } from 'pg';

// Return numeric (OID 1700) as string: money must never pass through a JS float.
types.setTypeParser(1700, (v) => v);
// Return int8/bigint (OID 20) as JS number: versions and counts stay far below 2^53.
types.setTypeParser(20, (v) => Number(v));

/** DI token for the process's pg Pool. */
export const PG_POOL = Symbol('PG_POOL');

export function createPool(connectionString: string, max: number): Pool {
  const pool = new Pool({ connectionString, max });
  // An idle client erroring (e.g. server restart) must not crash the process; the pool discards it.
  pool.on('error', (e) =>
    console.error(JSON.stringify({ msg: 'pg pool idle client error', error: e.message })),
  );
  return pool;
}
