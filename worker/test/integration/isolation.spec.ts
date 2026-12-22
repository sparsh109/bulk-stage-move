/**
 * Proves: workspace isolation of bulk work. Workers claim the job a message names (claimById); the predicate,
 * the token and the attempt cap are the same SQL as the former generic claim.
 *  - uq_one_running_per_ws + the claim predicate: at most ONE running job per workspace, while other
 *    workspaces proceed. Remove the predicate and a second worker claims workspace A's next job;
 *    remove the index and two racing claimers both succeed.
 *  - Leases: a live lease is never stolen; an expired one is reclaimed with a NEW fencing token.
 *  - Attempt cap: a job reclaimed more than MAX_ATTEMPTS times is failed, not retried forever.
 */
import {
  closeTestPool,
  createWorkspace,
  expireLease,
  insertJob,
  insertOpportunities,
  jobRow,
  resetDb,
  testPool,
} from '@bulk/shared/fixtures';
import type { ClaimedJob } from '@bulk/shared';
import type { Pool } from 'pg';
import { claimById, workerCfg, workerServices } from '../helpers/worker';

const cfg = workerCfg({ MAX_ATTEMPTS: 3 });
const claimResult = (id: string, c = cfg) => workerServices(c).claims.claimById(id);
const claimJob = (id: string, c = cfg) => claimById(id, c);
const withToken = (job: string, token: number): ClaimedJob => ({
  id: job,
  workspaceId: '',
  targetStage: '',
  token,
});
const releaseLease = (job: string, token: number) =>
  workerServices(cfg).claims.release(withToken(job, token));
const failJob = (job: string, token: number, msg: string) =>
  workerServices(cfg).claims.fail(withToken(job, token), msg);
let pool: Pool;

beforeAll(() => {
  pool = testPool();
});
afterAll(closeTestPool);
beforeEach(resetDb);

async function twoWorkspacesWithJobs() {
  const a = await createWorkspace('A');
  const b = await createWorkspace('B');
  const oa = await insertOpportunities(a, 20);
  const ob = await insertOpportunities(b, 10);
  const a1 = await insertJob(a, oa.slice(0, 10), { createdAt: '2026-01-01T00:00:00Z' });
  const a2 = await insertJob(a, oa.slice(10), { createdAt: '2026-01-01T00:00:01Z' });
  const b1 = await insertJob(b, ob, { createdAt: '2026-01-01T00:00:02Z' });
  return { a, b, a1, a2, b1 };
}

describe('claimById', () => {
  it('one running job per workspace; other workspaces proceed', async () => {
    const { a, b, a1, a2, b1 } = await twoWorkspacesWithJobs();

    const c1 = await claimResult(a1);
    const c2 = await claimResult(b1);
    const c3 = await claimResult(a2);
    expect(c1).toEqual({
      kind: 'claimed',
      job: { id: a1, workspaceId: a, targetStage: 'proposal_sent', token: 1 },
    });
    expect(c2).toEqual({
      kind: 'claimed',
      job: { id: b1, workspaceId: b, targetStage: 'proposal_sent', token: 1 },
    });
    expect(c3).toEqual({ kind: 'blocked', blockedBy: a1 }); // a2 is blocked by a1

    const j1 = await jobRow(a1);
    expect(j1).toMatchObject({ status: 'processing', attempt_count: 1 });
    expect(j1.started_at).not.toBeNull();
    expect(j1.locked_until.getTime()).toBeGreaterThan(Date.now());
    expect((await jobRow(a2)).status).toBe('queued');

    // After A's first job completes, A's second becomes claimable.
    await pool.query(
      `UPDATE bulk_jobs SET status = 'completed', locked_until = NULL, completed_at = now() WHERE id = $1`,
      [a1],
    );
    const c4 = await claimJob(a2);
    expect(c4?.id).toBe(a2);
  });

  it('concurrent claimers racing on the same workspace → exactly one processing', async () => {
    for (let round = 0; round < 10; round++) {
      await resetDb();
      const ws = await createWorkspace();
      const opps = await insertOpportunities(ws, 10);
      const jobs: string[] = [];
      for (let i = 0; i < 5; i++) jobs.push(await insertJob(ws, opps.slice(i * 2, i * 2 + 2)));

      // Five messages for five jobs of ONE workspace, processed at the same time by five slots.
      const results = await Promise.all(jobs.map((id) => claimResult(id)));
      expect(results.filter((r) => r.kind === 'claimed')).toHaveLength(1);
      // The losers are told to re-check later; a lost race on uq_one_running_per_ws is not an error.
      expect(results.filter((r) => r.kind === 'blocked')).toHaveLength(4);
      const running = await pool.query(
        `SELECT count(*)::int AS n FROM bulk_jobs WHERE status = 'processing'`,
      );
      expect(running.rows[0].n).toBe(1);
    }
  });

  it('a live lease is never stolen; an expired one is reclaimed with a new fencing token', async () => {
    const ws = await createWorkspace();
    const job = await insertJob(ws, await insertOpportunities(ws, 5));
    const first = await claimJob(job);
    expect(first?.token).toBe(1);
    expect(await claimResult(job)).toEqual({ kind: 'lease_live' });

    await expireLease(job);
    const second = await claimJob(job);
    expect(second).toMatchObject({ id: job, token: 2 });
    expect((await jobRow(job)).attempt_count).toBe(2);
  });

  it('a stalled job is resumed even when an older queued job of the same workspace exists', async () => {
    const ws = await createWorkspace();
    const opps = await insertOpportunities(ws, 10);
    const older = await insertJob(ws, opps.slice(0, 5), { createdAt: '2026-01-01T00:00:00Z' });
    const stalled = await insertJob(ws, opps.slice(5), { createdAt: '2026-01-01T00:00:05Z' });
    await pool.query(
      `UPDATE bulk_jobs SET status = 'processing', attempt_count = 1, locked_until = now() - interval '1s'
       WHERE id = $1`,
      [stalled],
    );
    // Without the predicate fix the older queued job is chosen, hits uq_one_running_per_ws, and the
    // stalled job is starved forever.
    const c = await claimJob(stalled);
    expect(c).toMatchObject({ id: stalled, token: 2 });
    expect(await claimResult(older)).toEqual({ kind: 'blocked', blockedBy: stalled });
    expect((await jobRow(older)).status).toBe('queued');
  });

  it('more than MAX_ATTEMPTS claims → job failed, claim returns null', async () => {
    const ws = await createWorkspace();
    const job = await insertJob(ws, await insertOpportunities(ws, 5));
    for (let i = 1; i <= cfg.MAX_ATTEMPTS; i++) {
      expect((await claimJob(job))?.token).toBe(i);
      await expireLease(job);
    }
    expect(await claimResult(job)).toEqual({ kind: 'attempts_exceeded', attempts: cfg.MAX_ATTEMPTS + 1 });
    const j = await jobRow(job);
    expect(j).toMatchObject({ status: 'failed', error: 'max attempts exceeded', locked_until: null });
    expect(j.completed_at).not.toBeNull();
    expect(await claimResult(job)).toEqual({ kind: 'terminal', status: 'failed' }); // never claimed again
  });

  it('releaseLease / failJob are fenced by the token', async () => {
    const ws = await createWorkspace();
    const job = await insertJob(ws, await insertOpportunities(ws, 5));
    const c = await claimJob(job);
    expect(await releaseLease(job, 99)).toBe(false);
    expect(await failJob(job, 99, 'x')).toBe(false);
    expect((await jobRow(job)).status).toBe('processing');

    expect(await releaseLease(job, c!.token)).toBe(true);
    // Released → immediately claimable again (token 2).
    expect((await claimJob(job))?.token).toBe(2);
  });

  it('an unknown job id → not_found', async () => {
    expect(await claimResult('0b9c7e8e-4f7a-4c55-9b1e-1f2d3c4b5a69')).toEqual({ kind: 'not_found' });
  });
});
