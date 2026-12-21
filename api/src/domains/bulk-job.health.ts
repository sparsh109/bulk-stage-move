/** Pure: no I/O and no clock. DB time is passed in, so health never depends on the API server's clock. */
export type JobHealth = 'queued' | 'waiting' | 'running' | 'stalled' | 'completed' | 'failed';

export interface HealthJob {
  status: string;
  /** Lease expiry (bulk_jobs.locked_until). */
  lockedUntil: Date | null;
}

/**
 * @param dbNow     DATABASE time.
 * @param blockedBy another processing job of the same workspace that blocks this one, if any.
 */
export function deriveHealth(job: HealthJob, dbNow: Date, blockedBy: string | null): JobHealth {
  switch (job.status) {
    case 'completed':
      return 'completed';
    case 'failed':
      return 'failed';
    case 'queued':
      // waiting = blocked by this workspace's running job; queued = waiting for a free worker slot.
      return blockedBy ? 'waiting' : 'queued';
    default:
      // processing: a live lease means a worker is on it; an expired one means it died
      // (it will be re-claimed automatically).
      return job.lockedUntil !== null && job.lockedUntil.getTime() >= dbNow.getTime() ? 'running' : 'stalled';
  }
}

/** Throughput since the job started, rounded to 0.1; null before start or when no time has elapsed. */
export function itemsPerSecond(processed: number, startedAt: Date | null, end: Date): number | null {
  if (!startedAt) return null;
  const seconds = (end.getTime() - startedAt.getTime()) / 1000;
  return seconds > 0 ? Math.round((processed / seconds) * 10) / 10 : null;
}

export type JobPhase = 'snapshotting' | 'moving' | null;

/** Which phase a processing job is in; null when it is not processing. */
export function derivePhase(status: string, snapshotDone: boolean): JobPhase {
  if (status !== 'processing') return null;
  return snapshotDone ? 'moving' : 'snapshotting';
}

/** The job size to show: final once the snapshot is done, the count seen at submit until then. */
export function jobSize(j: {
  snapshot_done: boolean;
  total_count: number;
  matched_at_submit: number | null;
}): number {
  return j.snapshot_done ? j.total_count : (j.matched_at_submit ?? j.total_count);
}
