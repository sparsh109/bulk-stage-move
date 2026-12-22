import { Client } from 'pg';
import type { Queryable } from './db';

/**
 * Session-level advisory locks: held until released or until the session ends (a crashed holder's lock is freed
 * by Postgres when its connection drops), so they need a DEDICATED connection, never a pooled one.
 * Keys are arbitrary constants; each use has its own (the migrator uses 727272).
 */
export const SWEEP_LOCK_KEY = 727273;

export class AdvisoryLockRepository {
  /** A dedicated connection for holding a session lock (outside any pool). */
  static async connect(connectionString: string, applicationName: string): Promise<Client> {
    const client = new Client({ connectionString, application_name: applicationName });
    await client.connect();
    return client;
  }

  /** Non-blocking: true if this session now holds (or already held) the lock. */
  async tryLock(db: Queryable, key: number): Promise<boolean> {
    const r = await db.query<{ locked: boolean }>('SELECT pg_try_advisory_lock($1) AS locked', [key]);
    return r.rows[0].locked;
  }
}
