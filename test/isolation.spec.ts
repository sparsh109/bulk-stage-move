/**
 * Proves: workspace isolation of bulk work.
 *  - uq_one_running_per_ws + the claim predicate: at most ONE running job per workspace, while other
 *    workspaces proceed. Remove the predicate and a second worker claims workspace A's next job;
 *    remove the index and two racing claimers both succeed.
 *  - Leases: a live lease is never stolen; an expired one is reclaimed with a NEW fencing token.
 *  - Attempt cap: a job reclaimed more than MAX_ATTEMPTS times is failed, not retried forever.
 *  - Workspace scoping on the HTTP API: another workspace's opportunity is a 404.
 */
import { INestApplication } from '@nestjs/common';
import request from 'supertest';
import { Pool } from 'pg';
import { claimJob, failJob, releaseLease } from '../apps/worker/src/job-claimer';
import { createTestApp } from './helpers/app';
import { closeTestPool, resetDb, testPool } from './helpers/db';
import { createWorkspace, insertOpportunities } from './helpers/fixtures';
import { expireLease, insertJob, jobRow, workerCfg } from './helpers/jobs';

const cfg = workerCfg({ MAX_ATTEMPTS: 3 });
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

describe('claimJob', () => {
  it('one running job per workspace; other workspaces proceed', async () => {
    const { a, b, a1, a2, b1 } = await twoWorkspacesWithJobs();

    const c1 = await claimJob(pool, cfg);
    const c2 = await claimJob(pool, cfg);
    const c3 = await claimJob(pool, cfg);
    expect(c1).toEqual({ id: a1, workspaceId: a, targetStage: 'proposal_sent', token: 1 });
    expect(c2).toEqual({ id: b1, workspaceId: b, targetStage: 'proposal_sent', token: 1 });
    expect(c3).toBeNull(); // a2 is blocked by a1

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
    const c4 = await claimJob(pool, cfg);
    expect(c4?.id).toBe(a2);
  });

  it('concurrent claimers racing on the same workspace → exactly one processing', async () => {
    for (let round = 0; round < 10; round++) {
      await resetDb();
      const ws = await createWorkspace();
      const opps = await insertOpportunities(ws, 10);
      for (let i = 0; i < 5; i++) await insertJob(ws, opps.slice(i * 2, i * 2 + 2));

      const results = await Promise.all(Array.from({ length: 5 }, () => claimJob(pool, cfg)));
      expect(results.filter((r) => r !== null)).toHaveLength(1);
      const running = await pool.query(
        `SELECT count(*)::int AS n FROM bulk_jobs WHERE status = 'processing'`,
      );
      expect(running.rows[0].n).toBe(1);
    }
  });

  it('a live lease is never stolen; an expired one is reclaimed with a new fencing token', async () => {
    const ws = await createWorkspace();
    const job = await insertJob(ws, await insertOpportunities(ws, 5));
    const first = await claimJob(pool, cfg);
    expect(first?.token).toBe(1);
    expect(await claimJob(pool, cfg)).toBeNull();

    await expireLease(job);
    const second = await claimJob(pool, cfg);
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
    const c = await claimJob(pool, cfg);
    expect(c).toMatchObject({ id: stalled, token: 2 });
    expect((await jobRow(older)).status).toBe('queued');
  });

  it('more than MAX_ATTEMPTS claims → job failed, claim returns null', async () => {
    const ws = await createWorkspace();
    const job = await insertJob(ws, await insertOpportunities(ws, 5));
    for (let i = 1; i <= cfg.MAX_ATTEMPTS; i++) {
      expect((await claimJob(pool, cfg))?.token).toBe(i);
      await expireLease(job);
    }
    expect(await claimJob(pool, cfg)).toBeNull();
    const j = await jobRow(job);
    expect(j).toMatchObject({ status: 'failed', error: 'max attempts exceeded', locked_until: null });
    expect(j.completed_at).not.toBeNull();
    expect(await claimJob(pool, cfg)).toBeNull(); // failed jobs are never claimed again
  });

  it('releaseLease / failJob are fenced by the token', async () => {
    const ws = await createWorkspace();
    const job = await insertJob(ws, await insertOpportunities(ws, 5));
    const c = await claimJob(pool, cfg);
    expect(await releaseLease(pool, job, 99)).toBe(false);
    expect(await failJob(pool, job, 99, 'x')).toBe(false);
    expect((await jobRow(job)).status).toBe('processing');

    expect(await releaseLease(pool, job, c!.token)).toBe(true);
    // Released → immediately claimable again (token 2).
    expect((await claimJob(pool, cfg))?.token).toBe(2);
  });
});

describe('HTTP workspace scoping', () => {
  let app: INestApplication;
  beforeAll(async () => {
    app = await createTestApp();
  });
  afterAll(async () => {
    await app.close();
  });

  it("another workspace's opportunity is 404 and list never leaks rows", async () => {
    const a = await createWorkspace('A');
    const b = await createWorkspace('B');
    const [oa] = await insertOpportunities(a, 3, { stage: 'qualified' });
    const patch = await request(app.getHttpServer())
      .patch(`/opportunities/${oa}/stage`)
      .set('X-Workspace-Id', b)
      .send({ toStage: 'negotiation' });
    expect(patch.status).toBe(404);
    const list = await request(app.getHttpServer())
      .get('/opportunities?stage=qualified')
      .set('X-Workspace-Id', b);
    expect(list.body.items).toEqual([]);
  });
});
