/**
 * Proves: GET /bulk-jobs/:id reflects COMMITTED state (counters written in the same transaction as each
 * batch) and derives health from DB time; another workspace's job is a 404 (existence never leaks).
 */
import { INestApplication } from '@nestjs/common';
import request from 'supertest';
import { Pool } from 'pg';
import { runBatch } from '../apps/worker/src/batch-processor';
import { claimJob, failJob } from '../apps/worker/src/job-claimer';
import { createTestApp } from './helpers/app';
import { closeTestPool, resetDb, testPool } from './helpers/db';
import { createWorkspace, insertOpportunities } from './helpers/fixtures';
import { expireLease, runToCompletion, workerCfg } from './helpers/jobs';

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

const cfg = workerCfg({ BATCH_SIZE: 100 });
const get = (ws: string, id: string) =>
  request(app.getHttpServer()).get(`/bulk-jobs/${id}`).set('X-Workspace-Id', ws);
const submit = async (ws: string, filter: object, targetStage = 'proposal_sent') => {
  const r = await request(app.getHttpServer())
    .post('/bulk-jobs')
    .set('X-Workspace-Id', ws)
    .send({ filter, targetStage });
  expect(r.status).toBe(202);
  return r.body.jobId as string;
};

describe('GET /bulk-jobs/:id', () => {
  it('queued → running with committed counts → completed', async () => {
    const ws = await createWorkspace();
    await insertOpportunities(ws, 250, { stage: 'qualified' });
    const id = await submit(ws, { stage: 'qualified', status: 'open' });

    const q = await get(ws, id);
    expect(q.status).toBe(200);
    expect(q.body).toEqual({
      jobId: id,
      workspaceId: ws,
      status: 'queued',
      health: 'queued',
      targetStage: 'proposal_sent',
      filter: { stage: 'qualified', status: 'open' },
      totalCount: 250,
      movedCount: 0,
      skippedCount: 0,
      remainingCount: 250,
      attemptCount: 0,
      itemsPerSecond: null,
      createdAt: expect.stringMatching(/Z$/),
      startedAt: null,
      lastProgressAt: null,
      leaseExpiresAt: null,
      completedAt: null,
      blockedByJobId: null,
      error: null,
    });

    const owner = await claimJob(pool, cfg);
    await pool.query(
      `UPDATE opportunities SET version = version + 1 WHERE id IN (
      SELECT opportunity_id FROM bulk_job_items WHERE job_id = $1 ORDER BY opportunity_id LIMIT 3)`,
      [id],
    );
    await runBatch(pool, owner!, cfg);
    const r = await get(ws, id);
    expect(r.body).toMatchObject({
      status: 'processing',
      health: 'running',
      movedCount: 97,
      skippedCount: 3,
      remainingCount: 150,
      attemptCount: 1,
      leaseExpiresAt: expect.stringMatching(/Z$/),
      startedAt: expect.stringMatching(/Z$/),
      lastProgressAt: expect.stringMatching(/Z$/),
    });
    expect(r.body.itemsPerSecond).toBeGreaterThan(0);

    await runToCompletion(pool, owner!, cfg);
    const done = await get(ws, id);
    expect(done.body).toMatchObject({
      status: 'completed',
      health: 'completed',
      movedCount: 247,
      skippedCount: 3,
      remainingCount: 0,
      leaseExpiresAt: null,
      completedAt: expect.stringMatching(/Z$/),
    });
    expect(done.body.itemsPerSecond).toBeGreaterThan(0);
  });

  it('waiting: queued behind another running job of the same workspace (blockedByJobId)', async () => {
    const ws = await createWorkspace();
    await insertOpportunities(ws, 20, { stage: 'qualified' });
    await insertOpportunities(ws, 20, { stage: 'contacted' });
    const first = await submit(ws, { stage: 'qualified' });
    const second = await submit(ws, { stage: 'contacted' });
    await claimJob(pool, cfg);
    const r = await get(ws, second);
    expect(r.body).toMatchObject({ status: 'queued', health: 'waiting', blockedByJobId: first });
    expect((await get(ws, first)).body).toMatchObject({ health: 'running', blockedByJobId: null });
  });

  it('stalled: processing with an expired lease (worker died)', async () => {
    const ws = await createWorkspace();
    await insertOpportunities(ws, 20, { stage: 'qualified' });
    const id = await submit(ws, { stage: 'qualified' });
    await claimJob(pool, cfg);
    await expireLease(id);
    expect((await get(ws, id)).body).toMatchObject({ status: 'processing', health: 'stalled' });
  });

  it('failed: shows the error', async () => {
    const ws = await createWorkspace();
    await insertOpportunities(ws, 20, { stage: 'qualified' });
    const id = await submit(ws, { stage: 'qualified' });
    const owner = await claimJob(pool, cfg);
    await failJob(pool, id, owner!.token, 'max attempts exceeded');
    expect((await get(ws, id)).body).toMatchObject({
      status: 'failed',
      health: 'failed',
      error: 'max attempts exceeded',
    });
  });

  it("another workspace's job, an unknown id, or a non-uuid → 404 BULK_JOB_NOT_FOUND", async () => {
    const a = await createWorkspace('A');
    const b = await createWorkspace('B');
    await insertOpportunities(a, 5, { stage: 'qualified' });
    const id = await submit(a, { stage: 'qualified' });
    for (const probe of [id, '9b2f8a52-6c1e-4b8e-9f3a-2d7c1e5b4a90', 'nope']) {
      const r = await get(b, probe);
      expect(r.status).toBe(404);
      expect(r.body.error.code).toBe('BULK_JOB_NOT_FOUND');
    }
  });
});
