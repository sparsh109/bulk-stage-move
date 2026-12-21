/**
 * Proves: resumability after a hard crash.
 *  - Batch atomicity: the worker is SIGKILLed in the MIDDLE of batch 4's transaction (after all its writes,
 *    before COMMIT). Exactly 3 batches (300 items) are visible afterwards — no half batch. Without the single
 *    transaction per batch, some opportunities of batch 4 would be moved with no item/counter/transition.
 *  - Lease recovery: the dead worker's lease simply expires; the job is then re-claimed with a new token.
 *  - Pending cursor: the resumed run continues from `status = 'pending'` and processes no item twice.
 * Also: SIGTERM is graceful — the worker finishes its batch, releases the lease and exits 0.
 */
import { INestApplication } from '@nestjs/common';
import request from 'supertest';
import { Pool } from 'pg';
import { claimJob } from '../apps/worker/src/job-claimer';
import { processJob } from '../apps/worker/src/job-runner';
import { createTestApp } from './helpers/app';
import { closeTestPool, resetDb, testPool } from './helpers/db';
import { createWorkspace, insertOpportunities } from './helpers/fixtures';
import { jobRow, workerCfg } from './helpers/jobs';
import { assertJobCorrect } from './helpers/verify';
import { spawnWorker, waitFor } from './helpers/worker-process';

let app: INestApplication;
let pool: Pool;
beforeAll(async () => {
  app = await createTestApp();
  pool = testPool();
});
afterAll(async () => {
  await app.close();
  await closeTestPool();
});
beforeEach(resetDb);

async function submitJob(n: number) {
  const ws = await createWorkspace();
  await insertOpportunities(ws, n, { stage: 'qualified' });
  const r = await request(app.getHttpServer())
    .post('/bulk-jobs')
    .set('X-Workspace-Id', ws)
    .send({ filter: { stage: 'qualified' }, targetStage: 'proposal_sent' });
  expect(r.status).toBe(202);
  return { ws, jobId: r.body.jobId as string };
}

const itemCounts = async (jobId: string) =>
  Object.fromEntries(
    (
      await pool.query<{ status: string; n: number }>(
        `SELECT status, count(*)::int AS n FROM bulk_job_items WHERE job_id = $1 GROUP BY status`,
        [jobId],
      )
    ).rows.map((r) => [r.status, r.n]),
  );

describe('crash mid-transaction and resume', () => {
  it('SIGKILL inside batch 4 leaves exactly 3 committed batches; a new owner finishes correctly', async () => {
    const { ws, jobId } = await submitJob(2000);

    const w = spawnWorker({ CRASH_AFTER_BATCHES: '3' });
    const exit = await w.exited;
    expect(exit.signal).toBe('SIGKILL');

    // Exactly 3 batches committed; batch 4's writes rolled back with the dead connection.
    const j = await jobRow(jobId);
    expect(j).toMatchObject({ status: 'processing', moved_count: 300, skipped_count: 0, attempt_count: 1 });
    expect(await itemCounts(jobId)).toEqual({ moved: 300, pending: 1700 });
    const tr = await pool.query(
      `SELECT count(*)::int AS n FROM opportunity_transitions WHERE bulk_job_id = $1`,
      [jobId],
    );
    expect(tr.rows[0].n).toBe(300);
    const movedOpps = await pool.query(
      `SELECT count(*)::int AS n FROM opportunities WHERE workspace_id = $1 AND stage = 'proposal_sent'`,
      [ws],
    );
    expect(movedOpps.rows[0].n).toBe(300);

    // Nobody renews the lease → it expires (this is what the progress endpoint reports as `stalled`).
    await waitFor(async () => (await jobRow(jobId)).locked_until < new Date(), 5000);
    const progress = await request(app.getHttpServer()).get(`/bulk-jobs/${jobId}`).set('X-Workspace-Id', ws);
    expect(progress.body).toMatchObject({
      status: 'processing',
      health: 'stalled',
      movedCount: 300,
      remainingCount: 1700,
    });

    // A new owner re-claims (token 2) and resumes from the pending cursor.
    const cfg = workerCfg();
    const owner = await claimJob(pool, cfg);
    expect(owner).toMatchObject({ id: jobId, token: 2 });
    expect(await processJob(pool, owner!, cfg, () => false, { log: () => undefined })).toBe('completed');

    expect(await jobRow(jobId)).toMatchObject({ status: 'completed', moved_count: 2000, skipped_count: 0 });
    await assertJobCorrect(jobId); // includes: no duplicate transitions, every item exactly once
  });

  it('SIGTERM: worker finishes its current batch, releases the lease and exits 0', async () => {
    const { jobId } = await submitJob(2000);
    const w = spawnWorker({ BATCH_PAUSE_MS: '100' });
    await waitFor(async () => (await jobRow(jobId)).moved_count >= 200, 30000);
    w.child.kill('SIGTERM');
    const exit = await w.exited;
    expect(exit).toEqual({ code: 0, signal: null });

    const j = await jobRow(jobId);
    expect(j.status).toBe('processing');
    expect(j.locked_until.getTime()).toBeLessThan(Date.now()); // released, immediately re-claimable
    expect(j.moved_count % 100).toBe(0); // only whole batches
    expect(await itemCounts(jobId)).toEqual({ moved: j.moved_count, pending: 2000 - j.moved_count });
  });

  it('a real worker process picks up a submitted job and completes it', async () => {
    const { jobId } = await submitJob(1000);
    const w = spawnWorker({});
    await waitFor(async () => (await jobRow(jobId)).status === 'completed', 30000);
    w.child.kill('SIGTERM');
    expect((await w.exited).code).toBe(0);
    expect(w.output()).toContain('"jobId"'); // one structured log line per batch
    await assertJobCorrect(jobId);
  });
});
