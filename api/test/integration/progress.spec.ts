/**
 * Proves: GET /bulk-jobs/:id reflects COMMITTED state (counters written in the same transaction as each
 * batch) and derives health from DB time; another workspace's job is a 404 (existence never leaks).
 */
import type { Express } from 'express';
import request from 'supertest';
import {
  claimNext,
  closeTestPool,
  createWorkspace,
  expireLease,
  failJob,
  insertOpportunities,
  resetDb,
  runJobToCompletion,
  runOneBatch,
  runSnapshot,
  testPool,
} from '@bulk/shared/fixtures';
import { buildTestApp } from '../helpers/app';

// Jobs are driven by the repository-level job driver (same fenced batch transaction as the worker).
let app: Express;
const pool = testPool;
beforeAll(() => {
  app = buildTestApp();
});
afterAll(async () => {
  await closeTestPool();
});
beforeEach(resetDb);
const get = (ws: string, id: string) => request(app).get(`/bulk-jobs/${id}`).set('X-Workspace-Id', ws);
const submit = async (ws: string, filter: object, targetStage = 'proposal_sent') => {
  const r = await request(app).post('/bulk-jobs').set('X-Workspace-Id', ws).send({ filter, targetStage });
  expect(r.status).toBe(202);
  return r.body.jobId as string;
};

describe('GET /bulk-jobs/:id', () => {
  it('queued → snapshotting → moving with committed counts → completed', async () => {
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
      phase: null,
      targetStage: 'proposal_sent',
      filter: { stage: 'qualified', status: 'open' },
      totalCount: 250, // the count seen at submit, until the snapshot is done
      matchedAtSubmit: 250,
      snapshottedCount: 0,
      movedCount: 0,
      skippedCount: 0,
      remainingCount: null, // total not final while the snapshot is pending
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

    const owner = await claimNext();
    expect((await get(ws, id)).body).toMatchObject({
      status: 'processing',
      health: 'running',
      phase: 'snapshotting',
      snapshottedCount: 0,
      remainingCount: null,
    });
    await runSnapshot(owner!);
    expect((await get(ws, id)).body).toMatchObject({
      phase: 'moving',
      totalCount: 250,
      snapshottedCount: 250,
      remainingCount: 250,
    });
    await pool().query(
      `UPDATE opportunities SET version = version + 1 WHERE id IN (
      SELECT opportunity_id FROM bulk_job_items WHERE job_id = $1 ORDER BY opportunity_id LIMIT 3)`,
      [id],
    );
    await runOneBatch(owner!);
    const r = await get(ws, id);
    expect(r.body).toMatchObject({
      status: 'processing',
      health: 'running',
      phase: 'moving',
      movedCount: 97,
      skippedCount: 3,
      remainingCount: 150,
      attemptCount: 1,
      leaseExpiresAt: expect.stringMatching(/Z$/),
      startedAt: expect.stringMatching(/Z$/),
      lastProgressAt: expect.stringMatching(/Z$/),
    });
    expect(r.body.itemsPerSecond).toBeGreaterThan(0);

    await runJobToCompletion(owner!);
    const done = await get(ws, id);
    expect(done.body).toMatchObject({
      status: 'completed',
      health: 'completed',
      phase: null,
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
    await claimNext();
    const r = await get(ws, second);
    expect(r.body).toMatchObject({ status: 'queued', health: 'waiting', blockedByJobId: first });
    expect((await get(ws, first)).body).toMatchObject({ health: 'running', blockedByJobId: null });
  });

  it('stalled: processing with an expired lease (worker died)', async () => {
    const ws = await createWorkspace();
    await insertOpportunities(ws, 20, { stage: 'qualified' });
    const id = await submit(ws, { stage: 'qualified' });
    await claimNext();
    await expireLease(id);
    expect((await get(ws, id)).body).toMatchObject({ status: 'processing', health: 'stalled' });
  });

  it('failed: shows the error', async () => {
    const ws = await createWorkspace();
    await insertOpportunities(ws, 20, { stage: 'qualified' });
    const id = await submit(ws, { stage: 'qualified' });
    const owner = await claimNext();
    await failJob(owner!, 'max attempts exceeded');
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
