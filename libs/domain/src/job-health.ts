export type JobHealth = 'queued' | 'waiting' | 'running' | 'stalled' | 'completed' | 'failed';

export interface HealthInput {
  status: string;
  /** Lease expiry (bulk_jobs.locked_until). */
  lockedUntil: Date | null;
  /** DATABASE time — never the API server clock. */
  dbNow: Date;
  /** Another processing job of the same workspace that blocks this one, if any. */
  blockedBy: string | null;
}

export function deriveHealth(i: HealthInput): JobHealth {
  switch (i.status) {
    case 'completed':
      return 'completed';
    case 'failed':
      return 'failed';
    case 'queued':
      // waiting = blocked by this workspace's running job; queued = waiting for a free worker slot.
      return i.blockedBy ? 'waiting' : 'queued';
    default:
      // processing: a live lease means a worker is on it; an expired one means it died
      // (it will be re-claimed automatically).
      return i.lockedUntil !== null && i.lockedUntil.getTime() >= i.dbNow.getTime() ? 'running' : 'stalled';
  }
}
