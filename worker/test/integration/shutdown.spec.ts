/**
 * Proves graceful worker shutdown on the REAL process: SIGTERM arrives while a batch transaction is in
 * progress (blocked on a row lock held by this test). The worker finishes THAT batch (it commits once the
 * lock is released), releases its lease (locked_until <= now()) instead of letting it expire, and exits 0.
 * Only whole batches are visible; another worker then completes the job correctly.
 */
import {
  assertJobCorrect,
  closeTestPool,
  createWorkspace,
  insertJob,
  insertOpportunities,
  jobRow,
  resetDb,
  testPool,
  testQueue,
  waitFor,
} from '@bulk/shared/fixtures';
import { BulkJobDispatcher } from '@bulk/shared/messaging';
import { claimById, workerCfg, workerServices } from '../helpers/worker';
import { spawnWorker } from '../helpers/worker-process';

beforeEach(resetDb);
afterAll(closeTestPool);

it('SIGTERM mid-batch: the batch commits, the lease is released, exit 0; the job completes later', async () => {
  const ws = await createWorkspace();
  const ids = await insertOpportunities(ws, 300);
  const jobId = await insertJob(ws, ids);

  // Lock one opportunity of batch 2 (items are processed in id order, 100 per batch).
  const holder = await testPool().connect();
  await holder.query('BEGIN');
  await holder.query('SELECT 1 FROM opportunities WHERE id = $1 FOR UPDATE', [[...ids].sort()[150]]);

  const w = spawnWorker({ BATCH_LOCK_TIMEOUT_MS: '1400', BATCH_STATEMENT_TIMEOUT_MS: '1500' });
  await new BulkJobDispatcher(testQueue(), 1000).dispatch(jobId, ws); // inserted directly: tell the worker
  try {
    await waitFor(async () => (await jobRow(jobId)).moved_count === 100, 20000); // batch 1 done, 2 blocked
    await new Promise((r) => setTimeout(r, 100));
    w.child.kill('SIGTERM');
    await new Promise((r) => setTimeout(r, 300)); // the signal is handled while batch 2 waits on the lock
  } finally {
    await holder.query('ROLLBACK');
    holder.release();
  }

  expect(await w.exited).toEqual({ code: 0, signal: null });
  expect(w.output()).toContain('"msg":"shutdown_started"');

  const j = await jobRow(jobId);
  expect(j.status).toBe('processing');
  expect(j.moved_count).toBe(200); // the in-progress batch finished; no third batch started
  expect(j.locked_until.getTime()).toBeLessThanOrEqual(Date.now()); // released, not left to expire
  const pending = await testPool().query(
    `SELECT count(*)::int AS n FROM bulk_job_items WHERE job_id = $1 AND status = 'pending'`,
    [jobId],
  );
  expect(pending.rows[0].n).toBe(100);

  // A new worker re-claims immediately and finishes.
  const { moves } = workerServices(workerCfg());
  const owner = await claimById(jobId);
  expect(owner).toMatchObject({ id: jobId, token: 2 });
  expect(await moves.processJob(owner!)).toBe('completed');
  await assertJobCorrect(jobId);
});
