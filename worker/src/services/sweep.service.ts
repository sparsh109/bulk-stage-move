import { Logger, sleep } from '@bulk/shared';
import type { AdvisoryLockRepository, BulkJobRepository } from '@bulk/shared/repositories';
import { SWEEP_LOCK_KEY } from '@bulk/shared/repositories';
import type { Client } from 'pg';

export interface SweepConfig {
  SWEEP_INTERVAL_MS: number;
  SWEEP_LIMIT: number;
}

export interface SweepDispatcher {
  dispatch(bulkJobId: string, workspaceId: string): Promise<'created' | 'exists'>;
}

/** A dedicated database session: the advisory lock lives exactly as long as it. */
export type LeaderSession = Client;

export interface SweepRound {
  leader: boolean;
  found: number;
  dispatched: number;
}

/**
 * Re-dispatches what Postgres says should be running (spec §2.6). Needed because the API's dispatch cannot be
 * written atomically with its commit (it can fail after the commit) and Redis can lose data.
 * Exactly one worker sweeps: the leader holds a session-level pg_try_advisory_lock on a DEDICATED connection
 * (not a pooled one, so slots never wait for it) and keeps it between rounds. If the leader dies, its session
 * ends, Postgres frees the lock, and another worker takes over on its next round.
 * Re-dispatching a job whose message still exists is a no-op (dedupe by jobId), so no outbox table or
 * "dispatched" column is needed.
 */
export class SweepService {
  private session: LeaderSession | undefined;

  constructor(
    private readonly connect: () => Promise<LeaderSession>,
    private readonly locks: AdvisoryLockRepository,
    private readonly jobs: BulkJobRepository,
    private readonly dispatcher: SweepDispatcher,
    private readonly config: SweepConfig,
    private readonly logger: Logger,
  ) {}

  /** Rounds until `signal` aborts: one at once (a restart heals immediately), then every SWEEP_INTERVAL_MS. */
  async run(signal: AbortSignal): Promise<void> {
    while (!signal.aborted) {
      try {
        await this.round();
      } catch (err) {
        // Database or Redis unreachable: try again next round. Never fatal: Postgres keeps the jobs.
        this.logger.warn({ err }, 'sweep round failed');
      }
      await sleep(this.config.SWEEP_INTERVAL_MS, signal); // ends immediately on abort
    }
    await this.stop();
  }

  async round(): Promise<SweepRound> {
    const db = await this.lead();
    if (!db) {
      this.logger.debug('sweep skipped: another worker is the leader');
      return { leader: false, found: 0, dispatched: 0 };
    }
    let rows;
    try {
      rows = await this.jobs.findClaimable(db, this.config.SWEEP_LIMIT);
    } catch (err) {
      await this.stop(); // the session may be broken; with it the lock. Reconnect next round.
      throw err;
    }
    let dispatched = 0;
    // Sequential, in findClaimable's order (reclaims, least-recently-served, age): BullMQ keeps insertion order.
    // A Redis error aborts the round (every dispatch would fail the same way); the next round retries.
    for (const r of rows) {
      if ((await this.dispatcher.dispatch(r.id, r.workspace_id)) === 'created') dispatched++;
    }
    const result = { found: rows.length, dispatched };
    if (dispatched > 0) this.logger.info(result, 'sweep round');
    else this.logger.debug(result, 'sweep round');
    return { leader: true, ...result };
  }

  /** Gives up leadership: ending the session releases the advisory lock. Safe to call when not the leader. */
  async stop(): Promise<void> {
    const s = this.session;
    this.session = undefined;
    if (s) await s.end().catch(() => undefined);
  }

  /** The leader session: kept while we hold the lock, otherwise one attempt per round. */
  private async lead(): Promise<LeaderSession | null> {
    if (this.session) return this.session;
    const s = await this.connect();
    // A dropped connection means the lock is gone too: forget the session (attached first, so an 'error'
    // emitted at any point is never unhandled).
    s.on('error', (err) => {
      this.logger.warn({ err }, 'sweep leader session lost');
      if (this.session === s) this.session = undefined;
    });
    let locked = false;
    try {
      locked = await this.locks.tryLock(s, SWEEP_LOCK_KEY);
    } finally {
      if (!locked) await s.end().catch(() => undefined);
    }
    if (!locked) return null;
    this.session = s;
    this.logger.info('sweep leadership acquired');
    return s;
  }
}
