/**
 * Proves what is kept of fair scheduling across workspaces with BullMQ dispatch (spec §2.7). BullMQ delivers
 * messages roughly FIFO, so claim order is no longer chosen by a query. What remains:
 *  - every claim stamps its workspace as served (same statement), and
 *  - the sweep dispatches least-recently-served workspaces first, and expired-lease reclaims (work already in
 *    flight) before any queued job.
 * One running job per workspace, the concurrency cap and "a blocked workspace never blocks others"
 * (processor.spec) complete the picture.
 */
import {
  closeTestPool,
  createWorkspace,
  expireLease,
  insertJob,
  insertOpportunities,
  resetDb,
  testPool,
} from '@bulk/shared/fixtures';
import { claimById, newSweep, recordingDispatcher, workerCfg } from '../helpers/worker';

beforeEach(resetDb);
afterAll(closeTestPool);

const complete = (id: string) =>
  testPool().query(
    `UPDATE bulk_jobs SET status = 'completed', locked_until = NULL, completed_at = now() WHERE id = $1`,
    [id],
  );

/** One sweep round with a dispatcher that records the order of the jobs it is given. */
async function sweepOrder(): Promise<string[]> {
  const rec = recordingDispatcher();
  const s = newSweep(workerCfg(), { dispatcher: rec });
  try {
    await s.round();
  } finally {
    await s.stop();
  }
  return rec.ids;
}

it('the sweep dispatches the least-recently-served workspace first (B is not starved behind A)', async () => {
  const a = await createWorkspace('A');
  const b = await createWorkspace('B');
  const oa = await insertOpportunities(a, 40);
  const ob = await insertOpportunities(b, 10);
  // A was served before: one of its jobs ran and finished.
  const a0 = await insertJob(a, oa.slice(0, 10), { createdAt: '2025-12-31T00:00:00Z' });
  expect(await claimById(a0)).not.toBeNull();
  await complete(a0);
  // A then queues 3 jobs; B queues 1 later.
  const a1 = await insertJob(a, oa.slice(10, 20), { createdAt: '2026-01-01T00:00:00Z' });
  const a2 = await insertJob(a, oa.slice(20, 30), { createdAt: '2026-01-01T00:00:01Z' });
  const a3 = await insertJob(a, oa.slice(30), { createdAt: '2026-01-01T00:00:02Z' });
  const b1 = await insertJob(b, ob, { createdAt: '2026-01-01T00:00:03Z' });

  expect(await sweepOrder()).toEqual([b1, a1, a2, a3]);
});

it('the claim stamps the workspace as served in the same statement', async () => {
  const a = await createWorkspace('A');
  const jobId = await insertJob(a, await insertOpportunities(a, 5));
  const before = await testPool().query(`SELECT last_bulk_claim_at FROM workspaces WHERE id = $1`, [a]);
  expect(before.rows[0].last_bulk_claim_at).toBeNull();
  const job = await claimById(jobId);
  const after = await testPool().query(
    `SELECT w.last_bulk_claim_at, j.started_at FROM workspaces w JOIN bulk_jobs j ON j.workspace_id = w.id WHERE j.id = $1`,
    [job!.id],
  );
  // Same statement → same transaction timestamp.
  expect(after.rows[0].last_bulk_claim_at).toEqual(after.rows[0].started_at);
});

it('the sweep lists expired-lease reclaims before any queued job, even of a never-served workspace', async () => {
  const a = await createWorkspace('A');
  const b = await createWorkspace('B');
  const stalled = await insertJob(a, await insertOpportunities(a, 5), { createdAt: '2026-01-01T00:00:05Z' });
  expect((await claimById(stalled))?.id).toBe(stalled); // A is now the most recently served workspace
  await expireLease(stalled); // its worker died
  const queuedB = await insertJob(b, await insertOpportunities(b, 5), { createdAt: '2026-01-01T00:00:00Z' });

  expect(await sweepOrder()).toEqual([stalled, queuedB]); // in-flight work first
});
