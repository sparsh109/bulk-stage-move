/**
 * Proves: bulk submit is idempotent and never answers 409.
 *  - uq_active_request (partial unique index on active jobs) + insert-the-job-row-FIRST + ON CONFLICT DO NOTHING:
 *    20 parallel identical submits create exactly one job and one snapshot. Remove the index and N jobs appear;
 *    move the job insert after the snapshot and duplicates build N snapshots before colliding.
 *  - The index covers ACTIVE jobs only: after completion the same request legitimately creates a new job.
 *  - Canonicalisation: the same filter written differently dedupes.
 *  - Snapshot cap: a filter wider than MAX_BULK_SIZE is rejected with 422 and leaves no job behind.
 *  - Submit is O(1) in the job size: it inserts the job row and a bounded count, never the items; the
 *    snapshot (items) is taken by the worker's snapshot phase (driven here by the job driver).
 */
import type { Express } from 'express';
import request from 'supertest';
import {
  claimNext,
  closeTestPool,
  createWorkspace,
  insertOpportunities,
  OWNER_A,
  OWNER_B,
  resetDb,
  runSnapshot,
  testPool,
} from '@bulk/shared/fixtures';
import { buildTestApp } from '../helpers/app';

const CAP = 1000;
let app: Express;
const statuses: number[] = [];

beforeAll(() => {
  app = buildTestApp({ MAX_BULK_SIZE: CAP });
});
afterAll(async () => {
  expect(statuses).not.toContain(409); // never 409 anywhere in this file
  await closeTestPool();
});
beforeEach(resetDb);

const submit = async (ws: string, body: object) => {
  const r = await request(app).post('/bulk-jobs').set('X-Workspace-Id', ws).send(body);
  statuses.push(r.status);
  return r;
};
const count = async (sql: string, params: unknown[] = []) =>
  (await testPool().query<{ n: number }>(sql, params)).rows[0].n;

const BODY = { filter: { stage: 'qualified', status: 'open' }, targetStage: 'proposal_sent' };

/** Claims the (only) queued job and runs its snapshot phase, as a worker would. */
const snapshot = async () => {
  const job = await claimNext();
  expect(job).not.toBeNull();
  expect(await runSnapshot(job!)).toBe('done');
};
const itemCount = (jobId: string) =>
  count(`SELECT count(*)::int AS n FROM bulk_job_items WHERE job_id = $1`, [jobId]);

describe('POST /bulk-jobs — creation and snapshot', () => {
  it('submit is O(1) in the job size: 202 with the count seen at submit, and no items inserted', async () => {
    const ws = await createWorkspace();
    await insertOpportunities(ws, 300, { stage: 'qualified' });
    const r = await submit(ws, BODY);
    expect(r.status).toBe(202);
    expect(r.body.totalCount).toBe(300);
    expect(await itemCount(r.body.jobId)).toBe(0);
    const job = await testPool().query(`SELECT * FROM bulk_jobs WHERE id = $1`, [r.body.jobId]);
    expect(job.rows[0]).toMatchObject({
      status: 'queued',
      total_count: 0,
      matched_at_submit: 300,
      snapshot_done: false,
      snapshot_cursor: null,
    });
    expect(job.rows[0].snapshot_cutoff).toEqual(job.rows[0].created_at);
  });

  it('creates a queued job with Location header; the snapshot phase captures exactly the matching rows', async () => {
    const ws = await createWorkspace();
    const other = await createWorkspace();
    const ids = await insertOpportunities(ws, 150, { stage: 'qualified' });
    await insertOpportunities(ws, 20, { stage: 'qualified', status: 'won' }); // status mismatch
    await insertOpportunities(ws, 30, { stage: 'new_lead' }); // stage mismatch
    await insertOpportunities(other, 40, { stage: 'qualified' }); // other workspace

    const r = await submit(ws, BODY);
    expect(r.status).toBe(202);
    expect(r.body).toEqual({
      jobId: expect.any(String),
      status: 'queued',
      totalCount: 150,
      createdAt: expect.stringMatching(/Z$/),
      replayed: false,
    });
    expect(r.headers.location).toBe(`/bulk-jobs/${r.body.jobId}`);
    expect(r.headers['idempotent-replayed']).toBeUndefined();

    await snapshot();
    const items = await testPool().query(
      `SELECT opportunity_id, from_stage, expected_version, status FROM bulk_job_items WHERE job_id = $1`,
      [r.body.jobId],
    );
    expect(items.rows.map((i) => i.opportunity_id).sort()).toEqual([...ids].sort());
    expect(items.rows.every((i) => i.from_stage === 'qualified' && i.expected_version === 1)).toBe(true);
    expect(items.rows.every((i) => i.status === 'pending')).toBe(true);

    const job = await testPool().query(`SELECT * FROM bulk_jobs WHERE id = $1`, [r.body.jobId]);
    expect(job.rows[0]).toMatchObject({
      workspace_id: ws,
      status: 'processing',
      total_count: 150,
      matched_at_submit: 150,
      snapshot_done: true,
      target_stage: 'proposal_sent',
      filters: { stage: 'qualified', status: 'open' },
      attempt_count: 1,
    });
  });

  it('applies owner, value-range (inclusive) and created-range (from inclusive, to exclusive) predicates', async () => {
    const ws = await createWorkspace();
    const t0 = '2025-07-01T00:00:00.000Z';
    const t1 = '2025-08-01T00:00:00.000Z';
    const hit = [
      ...(await insertOpportunities(ws, 3, { ownerId: OWNER_B, value: '100.00', createdAt: t0 })),
      ...(await insertOpportunities(ws, 2, {
        ownerId: OWNER_B,
        value: '500.00',
        createdAt: '2025-07-15T00:00:00Z',
      })),
    ];
    await insertOpportunities(ws, 4, { ownerId: OWNER_A, value: '200.00', createdAt: t0 }); // owner
    await insertOpportunities(ws, 4, { ownerId: OWNER_B, value: '99.99', createdAt: t0 }); // below min
    await insertOpportunities(ws, 4, { ownerId: OWNER_B, value: '500.01', createdAt: t0 }); // above max
    await insertOpportunities(ws, 4, { ownerId: OWNER_B, value: '200.00', createdAt: t1 }); // createdTo exclusive
    await insertOpportunities(ws, 4, {
      ownerId: OWNER_B,
      value: '200.00',
      createdAt: '2025-06-30T23:59:59Z',
    });

    const r = await submit(ws, {
      filter: { ownerId: OWNER_B, valueMin: 100, valueMax: '500', createdFrom: t0, createdTo: t1 },
      targetStage: 'negotiation',
    });
    expect(r.status).toBe(202);
    expect(r.body.totalCount).toBe(5);
    await snapshot();
    const items = await testPool().query(`SELECT opportunity_id FROM bulk_job_items WHERE job_id = $1`, [
      r.body.jobId,
    ]);
    expect(items.rows.map((i) => i.opportunity_id).sort()).toEqual(hit.sort());
  });

  it('excludes opportunities already in the target stage', async () => {
    const ws = await createWorkspace();
    await insertOpportunities(ws, 10, { ownerId: OWNER_B, stage: 'qualified' });
    await insertOpportunities(ws, 7, { ownerId: OWNER_B, stage: 'negotiation' });
    const r = await submit(ws, { filter: { ownerId: OWNER_B }, targetStage: 'negotiation' });
    expect(r.body.totalCount).toBe(10);
  });

  it('empty snapshot → job created directly as completed with totalCount 0', async () => {
    const ws = await createWorkspace();
    const r = await submit(ws, BODY);
    expect(r.status).toBe(202);
    expect(r.body).toMatchObject({ status: 'completed', totalCount: 0, replayed: false });
    const job = await testPool().query(`SELECT status, completed_at FROM bulk_jobs WHERE id = $1`, [
      r.body.jobId,
    ]);
    expect(job.rows[0].status).toBe('completed');
    expect(job.rows[0].completed_at).not.toBeNull();
  });
});

describe('POST /bulk-jobs — idempotency', () => {
  it('20 parallel identical submits → all 202, one job, one snapshot', async () => {
    const ws = await createWorkspace();
    await insertOpportunities(ws, 500, { stage: 'qualified' });
    const rs = await Promise.all(Array.from({ length: 20 }, () => submit(ws, BODY)));
    expect(rs.map((r) => r.status)).toEqual(Array(20).fill(202));
    const jobIds = new Set(rs.map((r) => r.body.jobId));
    expect(jobIds.size).toBe(1);
    expect(rs.filter((r) => r.body.replayed === false)).toHaveLength(1);
    expect(rs.every((r) => r.body.totalCount === 500)).toBe(true);
    expect(await count(`SELECT count(*)::int AS n FROM bulk_jobs`)).toBe(1);
    await snapshot();
    expect(await count(`SELECT count(*)::int AS n FROM bulk_job_items`)).toBe(500);
    expect(await count(`SELECT count(DISTINCT opportunity_id)::int AS n FROM bulk_job_items`)).toBe(500);
  });

  it('retry while queued, then while processing → same job, replayed, Idempotent-Replayed header', async () => {
    const ws = await createWorkspace();
    await insertOpportunities(ws, 50, { stage: 'qualified' });
    const first = await submit(ws, BODY);

    const retry = await submit(ws, BODY);
    expect(retry.status).toBe(202);
    expect(retry.body).toMatchObject({
      jobId: first.body.jobId,
      status: 'queued',
      totalCount: 50,
      replayed: true,
    });
    expect(retry.headers['idempotent-replayed']).toBe('true');

    await testPool().query(
      `UPDATE bulk_jobs SET status = 'processing', attempt_count = 1, locked_until = now() + interval '30s'
       WHERE id = $1`,
      [first.body.jobId],
    );
    const retry2 = await submit(ws, BODY);
    expect(retry2.status).toBe(202);
    expect(retry2.body).toMatchObject({ jobId: first.body.jobId, status: 'processing', replayed: true });
    expect(await count(`SELECT count(*)::int AS n FROM bulk_jobs`)).toBe(1);
  });

  it('same request after the job completed → a NEW job over only the rows matching now', async () => {
    const ws = await createWorkspace();
    await insertOpportunities(ws, 30, { stage: 'qualified' });
    const first = await submit(ws, BODY);
    // Simulate the completed job: its rows moved away from the filter.
    await testPool().query(
      `UPDATE opportunities SET stage = 'proposal_sent', version = version + 1 WHERE workspace_id = $1`,
      [ws],
    );
    await testPool().query(`UPDATE bulk_jobs SET status = 'completed', completed_at = now() WHERE id = $1`, [
      first.body.jobId,
    ]);
    await insertOpportunities(ws, 5, { stage: 'qualified' }); // newly matching

    const again = await submit(ws, BODY);
    expect(again.status).toBe(202);
    expect(again.body.jobId).not.toBe(first.body.jobId);
    expect(again.body).toMatchObject({ replayed: false, totalCount: 5, status: 'queued' });
  });

  it('same filter written differently (number vs decimal string, key order) → same job', async () => {
    const ws = await createWorkspace();
    await insertOpportunities(ws, 10, { stage: 'qualified', value: '150.00' });
    const a = await submit(ws, {
      filter: { valueMin: 100, stage: 'qualified' },
      targetStage: 'proposal_sent',
    });
    const b = await submit(ws, {
      targetStage: 'proposal_sent',
      filter: { stage: 'qualified', valueMin: '100.00' },
    });
    expect(a.status).toBe(202);
    expect(b.status).toBe(202);
    expect(b.body).toMatchObject({ jobId: a.body.jobId, replayed: true });
  });

  it('filter matching more than MAX_BULK_SIZE → 422 FILTER_TOO_BROAD and no job row', async () => {
    const ws = await createWorkspace();
    await insertOpportunities(ws, CAP + 1, { stage: 'qualified' });
    const r = await submit(ws, BODY);
    expect(r.status).toBe(422);
    expect(r.body).toEqual({
      error: { code: 'FILTER_TOO_BROAD', message: `Filter matches more than ${CAP} opportunities` },
    });
    expect(await count(`SELECT count(*)::int AS n FROM bulk_jobs`)).toBe(0);
    expect(await count(`SELECT count(*)::int AS n FROM bulk_job_items`)).toBe(0);
    // Deterministic: a retry gets the same answer, still nothing created.
    expect((await submit(ws, BODY)).status).toBe(422);
    expect(await count(`SELECT count(*)::int AS n FROM bulk_jobs`)).toBe(0);
  });

  it('exactly MAX_BULK_SIZE matches is accepted', async () => {
    const ws = await createWorkspace();
    await insertOpportunities(ws, CAP, { stage: 'qualified' });
    const r = await submit(ws, BODY);
    expect(r.status).toBe(202);
    expect(r.body.totalCount).toBe(CAP);
  });
});

describe('POST /bulk-jobs — validation', () => {
  it.each([
    ['empty filter', { filter: {}, targetStage: 'proposal_sent' }],
    ['missing filter', { targetStage: 'proposal_sent' }],
    ['invalid target', { filter: { stage: 'qualified' }, targetStage: 'bogus' }],
    ['stage === target', { filter: { stage: 'qualified' }, targetStage: 'qualified' }],
    ['invalid filter stage', { filter: { stage: 'bogus' }, targetStage: 'qualified' }],
    ['invalid status', { filter: { status: 'pending' }, targetStage: 'qualified' }],
    ['invalid owner', { filter: { ownerId: 'x' }, targetStage: 'qualified' }],
    ['valueMin > valueMax', { filter: { valueMin: 10, valueMax: '9.99' }, targetStage: 'qualified' }],
    ['bad money', { filter: { valueMin: '1.234' }, targetStage: 'qualified' }],
    [
      'createdFrom >= createdTo',
      {
        filter: { createdFrom: '2025-01-02T00:00:00Z', createdTo: '2025-01-01T00:00:00Z' },
        targetStage: 'qualified',
      },
    ],
    [
      'relative / no-offset date',
      { filter: { createdFrom: '2025-01-02T00:00:00' }, targetStage: 'qualified' },
    ],
    ['not a date', { filter: { createdFrom: 'yesterday' }, targetStage: 'qualified' }],
    ['unknown filter field', { filter: { stage: 'qualified', color: 'red' }, targetStage: 'proposal_sent' }],
    ['unknown top-level field', { filter: { stage: 'qualified' }, targetStage: 'proposal_sent', x: 1 }],
  ])('%s → 400 VALIDATION_ERROR, nothing created', async (_name, body) => {
    const ws = await createWorkspace();
    await insertOpportunities(ws, 5, { stage: 'qualified' });
    const r = await submit(ws, body);
    expect(r.status).toBe(400);
    expect(r.body.error.code).toBe('VALIDATION_ERROR');
    expect(await count(`SELECT count(*)::int AS n FROM bulk_jobs`)).toBe(0);
  });
});
