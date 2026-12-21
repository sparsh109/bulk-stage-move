/**
 * Proves: the job loop's back-off and shutdown behaviour.
 *  - A held row lock makes the batch fail with lock_timeout (55P03). That is TRANSIENT: the runner backs
 *    off and retries the whole batch, which then succeeds — bulk yields to interactive writers instead of
 *    queueing behind them. Without isTransient() the job would release its lease on the first lock wait.
 *  - After BATCH_MAX_TRANSIENT_RETRIES consecutive failures it releases the lease (another claim continues).
 *  - stopping() → the lease is released between batches with committed progress intact.
 *  - A non-transient error is recorded on the job and the lease released (re-claimed up to MAX_ATTEMPTS).
 */
import { Pool, PoolClient } from 'pg';
import { isTransient } from '@app/db/pg-errors';
import { claimJob } from '../apps/worker/src/job-claimer';
import { processJob } from '../apps/worker/src/job-runner';
import { closeTestPool, resetDb, testPool } from './helpers/db';
import { createWorkspace, insertOpportunities } from './helpers/fixtures';
import { insertJob, jobRow, workerCfg } from './helpers/jobs';
import { assertJobCorrect } from './helpers/verify';

let pool: Pool;
beforeAll(() => {
  pool = testPool();
});
afterAll(closeTestPool);
beforeEach(resetDb);

const quiet = { log: () => undefined };

async function lockRow(id: string): Promise<PoolClient> {
  const c = await pool.connect();
  await c.query('BEGIN');
  await c.query('SELECT 1 FROM opportunities WHERE id = $1 FOR UPDATE', [id]);
  return c;
}

describe('isTransient', () => {
  it.each(['55P03', '57014', '40P01', '40001', '57P01', '08006', '08003'])('%s is transient', (code) => {
    expect(isTransient(Object.assign(new Error('x'), { code }))).toBe(true);
  });
  it('connection-level node errors are transient', () => {
    expect(isTransient(Object.assign(new Error('x'), { code: 'ECONNRESET' }))).toBe(true);
    expect(isTransient(new Error('Connection terminated unexpectedly'))).toBe(true);
  });
  it.each(['23505', '23514', '22P02', undefined])('%s is not transient', (code) => {
    expect(isTransient(Object.assign(new Error('x'), { code }))).toBe(false);
  });
});

describe('processJob', () => {
  it('retries a batch blocked by a row lock (lock_timeout) and completes once the lock is released', async () => {
    const ws = await createWorkspace();
    const ids = await insertOpportunities(ws, 300);
    const jobId = await insertJob(ws, ids);
    const cfg = workerCfg({ BATCH_LOCK_TIMEOUT_MS: 200 });
    const owner = await claimJob(pool, cfg);

    const sorted = [...ids].sort();
    const holder = await lockRow(sorted[150]); // inside batch 2
    const errors: string[] = [];
    const run = processJob(pool, owner!, cfg, () => false, {
      log: (l) => {
        if (l.transientError) errors.push(String(l.transientError));
      },
    });
    await new Promise((r) => setTimeout(r, 700));
    await holder.query('ROLLBACK');
    holder.release();

    expect(await run).toBe('completed');
    expect(errors.length).toBeGreaterThanOrEqual(1);
    expect(errors[0]).toBe('55P03');
    expect(await jobRow(jobId)).toMatchObject({ status: 'completed', moved_count: 300, skipped_count: 0 });
    await assertJobCorrect(jobId);
  });

  it('gives up after BATCH_MAX_TRANSIENT_RETRIES and releases the lease, keeping committed batches', async () => {
    const ws = await createWorkspace();
    const ids = await insertOpportunities(ws, 300);
    const jobId = await insertJob(ws, ids);
    const cfg = workerCfg({ BATCH_LOCK_TIMEOUT_MS: 100, BATCH_MAX_TRANSIENT_RETRIES: 2 });
    const owner = await claimJob(pool, cfg);
    const holder = await lockRow([...ids].sort()[150]);
    try {
      expect(await processJob(pool, owner!, cfg, () => false, quiet)).toBe('gave_up');
    } finally {
      await holder.query('ROLLBACK');
      holder.release();
    }
    const j = await jobRow(jobId);
    expect(j).toMatchObject({ status: 'processing', moved_count: 100 });
    expect(j.locked_until.getTime()).toBeLessThan(Date.now());
    // Another claim continues where it stopped.
    const next = await claimJob(pool, cfg);
    expect(next?.token).toBe(2);
    expect(await processJob(pool, next!, cfg, () => false, quiet)).toBe('completed');
    await assertJobCorrect(jobId);
  });

  it('stopping() releases the lease between batches', async () => {
    const ws = await createWorkspace();
    const jobId = await insertJob(ws, await insertOpportunities(ws, 500));
    const cfg = workerCfg();
    const owner = await claimJob(pool, cfg);
    let batches = 0;
    const out = await processJob(pool, owner!, cfg, () => batches >= 2, {
      log: (l) => {
        if (l.batch) batches++;
      },
    });
    expect(out).toBe('stopped');
    const j = await jobRow(jobId);
    expect(j).toMatchObject({ status: 'processing', moved_count: 200 });
    expect(j.locked_until.getTime()).toBeLessThan(Date.now());
  });

  it('a non-transient error is recorded on the job and the lease released', async () => {
    const ws = await createWorkspace();
    const jobId = await insertJob(ws, await insertOpportunities(ws, 50));
    const cfg = workerCfg();
    const owner = await claimJob(pool, cfg);
    // Trip the counters CHECK (moved + skipped <= total) by shrinking total_count below one batch:
    // step (5) then fails with 23514, a non-transient error.
    await pool.query(`UPDATE bulk_jobs SET total_count = 10 WHERE id = $1`, [jobId]);
    expect(await processJob(pool, owner!, cfg, () => false, quiet)).toBe('error');
    const j = await jobRow(jobId);
    expect(j.error).toMatch(/check constraint/i);
    expect(j.status).toBe('processing');
    expect(j.moved_count).toBe(0); // nothing partial: the failing batch rolled back entirely
    expect(j.locked_until.getTime()).toBeLessThan(Date.now());
  });

  it('lost lease ends the loop without writing', async () => {
    const ws = await createWorkspace();
    const jobId = await insertJob(ws, await insertOpportunities(ws, 50));
    const cfg = workerCfg();
    const owner = await claimJob(pool, cfg);
    await pool.query(`UPDATE bulk_jobs SET attempt_count = 7 WHERE id = $1`, [jobId]);
    expect(await processJob(pool, owner!, cfg, () => false, quiet)).toBe('lost_lease');
    expect((await jobRow(jobId)).moved_count).toBe(0);
  });
});
