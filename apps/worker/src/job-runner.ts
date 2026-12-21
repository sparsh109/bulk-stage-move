import { Pool } from 'pg';
import { isTransient, pgCode } from '@app/db/pg-errors';
import { AppConfig } from '@app/domain/config';
import { BatchHooks, runBatch } from './batch-processor';
import { ClaimedJob, releaseLease } from './job-claimer';
import { sleep as defaultSleep } from './sleep';

export type JobOutcome = 'completed' | 'lost_lease' | 'stopped' | 'gave_up' | 'error';

export interface ProcessOptions {
  /** One structured line per batch / event. Defaults to JSON on stdout. */
  log?: (line: Record<string, unknown>) => void;
  hooks?: BatchHooks;
  sleep?: (ms: number) => Promise<void>;
}

const defaultLog = (line: Record<string, unknown>) => console.log(JSON.stringify(line));

/**
 * Drives one claimed job batch by batch until it completes, the lease is lost, we are asked to stop,
 * or errors make us hand it back. Never throws for job-level problems: the lease/attempt mechanism
 * (another claim, up to MAX_ATTEMPTS) is the retry path.
 */
export async function processJob(
  pool: Pool,
  job: ClaimedJob,
  cfg: AppConfig,
  stopping: () => boolean,
  opts: ProcessOptions = {},
): Promise<JobOutcome> {
  const log = opts.log ?? defaultLog;
  const sleep = opts.sleep ?? defaultSleep;
  const base = { jobId: job.id, token: job.token };
  let transientFailures = 0;
  let batch = 0;

  const release = async () => {
    try {
      await releaseLease(pool, job.id, job.token);
    } catch (e) {
      // DB unreachable: the lease simply expires on its own (≤ LEASE_SECONDS).
      log({ ...base, msg: 'release lease failed', error: (e as Error).message });
    }
  };

  for (;;) {
    if (stopping()) {
      await release(); // graceful shutdown: hand back now instead of waiting for lease expiry
      log({ ...base, msg: 'stopped, lease released', batches: batch });
      return 'stopped';
    }
    const started = Date.now();
    try {
      const r = await runBatch(pool, job, cfg, opts.hooks);
      transientFailures = 0;
      if (r.outcome === 'lost_lease') {
        log({ ...base, msg: 'lost lease' });
        return 'lost_lease';
      }
      if (r.outcome === 'completed') {
        log({ ...base, msg: 'job completed', batches: batch });
        return 'completed';
      }
      batch++;
      log({ ...base, batch, moved: r.moved, skipped: r.skipped, ms: Date.now() - started });
      // Pacing: bounded write rate per job, leaves room for interactive traffic.
      if (cfg.BATCH_PAUSE_MS > 0) await sleep(cfg.BATCH_PAUSE_MS);
    } catch (e) {
      if (isTransient(e)) {
        transientFailures++;
        log({
          ...base,
          msg: 'transient batch failure',
          transientError: pgCode(e) ?? (e as Error).message,
          attempt: transientFailures,
        });
        if (transientFailures > cfg.BATCH_MAX_TRANSIENT_RETRIES) {
          await release(); // another claim continues (attempt_count++)
          return 'gave_up';
        }
        // Exponential back-off with jitter, capped at 5 s.
        await sleep(Math.min(100 * 2 ** transientFailures, 5000) + Math.floor(Math.random() * 100));
        continue;
      }
      const message = (e as Error).message ?? String(e);
      log({ ...base, msg: 'batch failed', error: message });
      try {
        // Fenced: record the error only if we still own the job.
        await pool.query(`UPDATE bulk_jobs SET error = $3 WHERE id = $1 AND attempt_count = $2`, [
          job.id,
          job.token,
          message,
        ]);
      } catch {
        /* best effort */
      }
      await release(); // re-claimed up to MAX_ATTEMPTS, then failed by claimJob
      return 'error';
    }
  }
}
