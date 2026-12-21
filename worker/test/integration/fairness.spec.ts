/**
 * Proves fair scheduling across workspaces (spec §10): queued jobs are claimed least-recently-served
 * workspace first, so one workspace with many queued jobs cannot make another wait behind all of them —
 * while expired-lease reclaims (work already in flight) still come before any queued job.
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
import { workerCfg, workerServices } from '../helpers/worker';

beforeEach(resetDb);
afterAll(closeTestPool);

const claim = () => workerServices(workerCfg()).claims.claim();
const complete = (id: string) =>
  testPool().query(
    `UPDATE bulk_jobs SET status = 'completed', locked_until = NULL, completed_at = now() WHERE id = $1`,
    [id],
  );

it('A queues 3 jobs, B queues 1 later; one slot claims A1, B1, A2, A3 (B is not starved behind A)', async () => {
  const a = await createWorkspace('A');
  const b = await createWorkspace('B');
  const oa = await insertOpportunities(a, 30);
  const ob = await insertOpportunities(b, 10);
  const a1 = await insertJob(a, oa.slice(0, 10), { createdAt: '2026-01-01T00:00:00Z' });
  const a2 = await insertJob(a, oa.slice(10, 20), { createdAt: '2026-01-01T00:00:01Z' });
  const a3 = await insertJob(a, oa.slice(20), { createdAt: '2026-01-01T00:00:02Z' });
  const b1 = await insertJob(b, ob, { createdAt: '2026-01-01T00:00:03Z' });

  const order: string[] = [];
  for (let i = 0; i < 4; i++) {
    const job = await claim();
    expect(job).not.toBeNull();
    order.push(job!.id);
    await complete(job!.id); // one slot: the job finishes before the next claim
  }
  expect(order).toEqual([a1, b1, a2, a3]);
  expect(await claim()).toBeNull();
});

it('the claim stamps the workspace as served in the same statement', async () => {
  const a = await createWorkspace('A');
  await insertJob(a, await insertOpportunities(a, 5));
  const before = await testPool().query(`SELECT last_bulk_claim_at FROM workspaces WHERE id = $1`, [a]);
  expect(before.rows[0].last_bulk_claim_at).toBeNull();
  const job = await claim();
  const after = await testPool().query(
    `SELECT w.last_bulk_claim_at, j.started_at FROM workspaces w JOIN bulk_jobs j ON j.workspace_id = w.id WHERE j.id = $1`,
    [job!.id],
  );
  // Same statement → same transaction timestamp.
  expect(after.rows[0].last_bulk_claim_at).toEqual(after.rows[0].started_at);
});

it('an expired-lease reclaim is chosen before any queued job, even of a never-served workspace', async () => {
  const a = await createWorkspace('A');
  const b = await createWorkspace('B');
  const stalled = await insertJob(a, await insertOpportunities(a, 5), { createdAt: '2026-01-01T00:00:05Z' });
  expect((await claim())?.id).toBe(stalled); // A is now the most recently served workspace
  await expireLease(stalled); // its worker died
  const queuedB = await insertJob(b, await insertOpportunities(b, 5), { createdAt: '2026-01-01T00:00:00Z' });

  const next = await claim();
  expect(next).toMatchObject({ id: stalled, token: 2 }); // in-flight work first
  expect((await claim())?.id).toBe(queuedB);
});
