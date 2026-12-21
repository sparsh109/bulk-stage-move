/**
 * Proves: the fencing token. A worker whose lease expired and was re-claimed (a "zombie": paused by GC,
 * network partition, …) can NOT write anything when it wakes up, because the batch's first statement is
 * `UPDATE bulk_jobs … WHERE attempt_count = <token>` and 0 rows → rollback → 'lost_lease'.
 * Remove `attempt_count = $token` from that fence and the zombie would process a batch alongside the new
 * owner, double-counting progress.
 */
import { Pool } from 'pg';
import { runBatch } from '../apps/worker/src/batch-processor';
import { claimJob } from '../apps/worker/src/job-claimer';
import { closeTestPool, resetDb, testPool } from './helpers/db';
import { createWorkspace, insertOpportunities } from './helpers/fixtures';
import { expireLease, insertJob, jobRow, runToCompletion, workerCfg } from './helpers/jobs';
import { assertJobCorrect } from './helpers/verify';

const cfg = workerCfg({ BATCH_SIZE: 100 });
let pool: Pool;
beforeAll(() => {
  pool = testPool();
});
afterAll(closeTestPool);
beforeEach(resetDb);

const snapshotState = async (ws: string, job: string) => ({
  opps: (
    await pool.query(`SELECT id, stage, version FROM opportunities WHERE workspace_id = $1 ORDER BY id`, [ws])
  ).rows,
  items: (
    await pool.query(`SELECT status, count(*)::int FROM bulk_job_items WHERE job_id = $1 GROUP BY 1`, [job])
  ).rows,
  transitions: (await pool.query(`SELECT count(*)::int AS n FROM opportunity_transitions`)).rows[0].n,
  counters: await pool
    .query(`SELECT moved_count, skipped_count FROM bulk_jobs WHERE id = $1`, [job])
    .then((r) => r.rows[0]),
});

describe('fencing token', () => {
  it('a stale owner (token 1) writes nothing after the job was re-claimed (token 2)', async () => {
    const ws = await createWorkspace();
    const jobId = await insertJob(ws, await insertOpportunities(ws, 250, { stage: 'qualified' }));

    const owner1 = await claimJob(pool, cfg);
    expect(owner1?.token).toBe(1);
    await expireLease(jobId);
    const owner2 = await claimJob(pool, cfg);
    expect(owner2?.token).toBe(2);

    const before = await snapshotState(ws, jobId);
    const zombie = await runBatch(pool, owner1!, cfg);
    expect(zombie).toEqual({ outcome: 'lost_lease', moved: 0, skipped: 0 });
    expect(await snapshotState(ws, jobId)).toEqual(before);

    const real = await runBatch(pool, owner2!, cfg);
    expect(real).toEqual({ outcome: 'progress', moved: 100, skipped: 0 });
    const j = await jobRow(jobId);
    expect(j).toMatchObject({ moved_count: 100, skipped_count: 0, status: 'processing' });
    expect(j.last_progress_at).not.toBeNull();

    // The zombie stays fenced out for the rest of the job.
    expect((await runBatch(pool, owner1!, cfg)).outcome).toBe('lost_lease');

    expect(await runToCompletion(pool, owner2!, cfg)).toBe('completed');
    const done = await jobRow(jobId);
    expect(done).toMatchObject({ status: 'completed', moved_count: 250, locked_until: null });
    expect(done.completed_at).not.toBeNull();
    await assertJobCorrect(jobId);
  });

  it('every batch renews the lease (heartbeat)', async () => {
    const ws = await createWorkspace();
    const jobId = await insertJob(ws, await insertOpportunities(ws, 150));
    const owner = await claimJob(pool, cfg);
    await pool.query(`UPDATE bulk_jobs SET locked_until = now() + interval '100 ms' WHERE id = $1`, [jobId]);
    await runBatch(pool, owner!, cfg);
    const j = await jobRow(jobId);
    expect(j.locked_until.getTime() - Date.now()).toBeGreaterThan(1000); // renewed to ~LEASE_SECONDS (2s)
  });

  it('a completed or failed job cannot be written to, even with the right token', async () => {
    const ws = await createWorkspace();
    const jobId = await insertJob(ws, await insertOpportunities(ws, 10));
    const owner = await claimJob(pool, cfg);
    await pool.query(`UPDATE bulk_jobs SET status = 'failed' WHERE id = $1`, [jobId]);
    expect((await runBatch(pool, owner!, cfg)).outcome).toBe('lost_lease');
    const items = await pool.query(`SELECT count(*)::int AS n FROM bulk_job_items WHERE status <> 'pending'`);
    expect(items.rows[0].n).toBe(0);
  });
});
