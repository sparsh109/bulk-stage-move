/**
 * Proves the worker-side chunked snapshot (spec §9):
 *  - a SIGKILL in the middle of a chunk's transaction leaves exactly the committed chunks (items, total and
 *    cursor agree), and the next owner resumes from the cursor with no duplicate items;
 *  - the cutoff: rows created after submission are never snapshotted or moved;
 *  - edit-before-read: a row moved out of the filter before its chunk is read is not snapshotted;
 *  - the cap: rows that moved INTO the filter after submit cannot grow the job past MAX_BULK_SIZE — the
 *    snapshot is truncated, the note is recorded (and survives a re-claim), the job still completes;
 *  - chunks are fenced: a stale owner's chunk writes nothing.
 */
import type { Express } from 'express';
import request from 'supertest';
import {
  assertJobCorrect,
  closeTestPool,
  createWorkspace,
  expireLease,
  insertOpportunities,
  jobRow,
  resetDb,
  testPool,
  waitFor,
} from '@bulk/shared/fixtures';
import { buildTestApp } from '../helpers/api';
import { workerCfg, workerServices } from '../helpers/worker';
import { spawnWorker } from '../helpers/worker-process';

let app: Express;
beforeAll(() => {
  app = buildTestApp({ MAX_BULK_SIZE: 100_000 });
});
afterAll(closeTestPool);
beforeEach(resetDb);

const q = async <T = Record<string, unknown>>(sql: string, params: unknown[] = []) =>
  (await testPool().query(sql, params)).rows as T[];
const submit = async (ws: string, filter: object, targetStage = 'proposal_sent', api = app) => {
  const r = await request(api).post('/bulk-jobs').set('X-Workspace-Id', ws).send({ filter, targetStage });
  expect(r.status).toBe(202);
  return r.body.jobId as string;
};
const itemIds = async (jobId: string) =>
  (
    await q<{ id: string }>(`SELECT opportunity_id AS id FROM bulk_job_items WHERE job_id = $1 ORDER BY 1`, [
      jobId,
    ])
  ).map((r) => r.id);

describe('snapshot phase', () => {
  it('SIGKILL inside chunk 3 leaves exactly 2 committed chunks; a new owner resumes from the cursor', async () => {
    const ws = await createWorkspace();
    const ids = (await insertOpportunities(ws, 1000, { stage: 'qualified' })).sort();
    const jobId = await submit(ws, { stage: 'qualified' });

    const w = spawnWorker({ SNAPSHOT_CHUNK_SIZE: '100', CRASH_DURING_SNAPSHOT_AFTER_CHUNKS: '2' });
    expect((await w.exited).signal).toBe('SIGKILL');

    const j = await jobRow(jobId);
    expect(j).toMatchObject({ status: 'processing', snapshot_done: false, total_count: 200, moved_count: 0 });
    expect(j.snapshot_cursor).toBe(ids[199]); // last id of chunk 2
    expect(await itemIds(jobId)).toEqual(ids.slice(0, 200)); // nothing of chunk 3
    expect((await q(`SELECT 1 FROM opportunity_transitions`)).length).toBe(0);

    await waitFor(async () => (await jobRow(jobId)).locked_until < new Date(), 5000);
    const { claims, snapshot, moves } = workerServices(workerCfg({ SNAPSHOT_CHUNK_SIZE: 100 }));
    const owner = await claims.claim();
    expect(owner).toMatchObject({ id: jobId, token: 2 });
    expect(await snapshot.run(owner!)).toBe('done');
    expect(await jobRow(jobId)).toMatchObject({ snapshot_done: true, total_count: 1000 });
    expect(await itemIds(jobId)).toEqual(ids); // every row exactly once (PK would reject a duplicate)
    expect(await moves.processJob(owner!)).toBe('completed');
    await assertJobCorrect(jobId);
  });

  it('cutoff: opportunities created after submission are never snapshotted or moved', async () => {
    const ws = await createWorkspace();
    await insertOpportunities(ws, 50, { stage: 'qualified' });
    const jobId = await submit(ws, { stage: 'qualified' });
    const late = await insertOpportunities(ws, 30, { stage: 'qualified' }); // match the filter, but too late

    const { claims, snapshot, moves } = workerServices();
    const owner = await claims.claim();
    expect(await snapshot.run(owner!)).toBe('done');
    expect(await moves.processJob(owner!)).toBe('completed');

    expect(await jobRow(jobId)).toMatchObject({ total_count: 50, moved_count: 50 });
    const lateRows = await q(`SELECT stage FROM opportunities WHERE id = ANY($1::uuid[])`, [late]);
    expect(lateRows.every((r) => r.stage === 'qualified')).toBe(true);
    await assertJobCorrect(jobId);
  });

  it('edit-before-read: a record moved out of the filter before its chunk is read is not snapshotted', async () => {
    const ws = await createWorkspace();
    const ids = await insertOpportunities(ws, 300, { stage: 'qualified' });
    const jobId = await submit(ws, { stage: 'qualified' });
    const edited = ids.slice(0, 10);
    for (const id of edited) {
      const r = await request(app)
        .patch(`/opportunities/${id}/stage`)
        .set('X-Workspace-Id', ws)
        .send({ toStage: 'negotiation' });
      expect(r.status).toBe(200);
    }

    const { claims, snapshot, moves } = workerServices();
    const owner = await claims.claim();
    expect(await snapshot.run(owner!)).toBe('done');
    expect(await moves.processJob(owner!)).toBe('completed');

    expect(await jobRow(jobId)).toMatchObject({
      matched_at_submit: 300,
      total_count: 290,
      moved_count: 290,
      skipped_count: 0,
    });
    const rows = await q(
      `SELECT o.stage, (SELECT count(*)::int FROM opportunity_transitions t WHERE t.opportunity_id = o.id AND t.source = 'bulk') AS bulk
       FROM opportunities o WHERE o.id = ANY($1::uuid[])`,
      [edited],
    );
    expect(rows).toEqual(Array(10).fill({ stage: 'negotiation', bulk: 0 }));
    await assertJobCorrect(jobId);
  });

  it('cap: rows moved INTO the filter after submit are truncated at MAX_BULK_SIZE; the note survives a re-claim', async () => {
    const CAP = 100;
    const capped = buildTestApp({ MAX_BULK_SIZE: CAP });
    const ws = await createWorkspace();
    await insertOpportunities(ws, CAP, { stage: 'qualified' });
    const movedIn = await insertOpportunities(ws, 20, { stage: 'contacted' });
    const jobId = await submit(ws, { stage: 'qualified' }, 'proposal_sent', capped); // exactly the cap: accepted
    // Existed before the cutoff, now match the filter.
    await testPool().query(
      `UPDATE opportunities SET stage = 'qualified', version = version + 1 WHERE id = ANY($1::uuid[])`,
      [movedIn],
    );

    const cfg = workerCfg({ MAX_BULK_SIZE: CAP });
    const { claims, snapshot } = workerServices(cfg);
    const owner = await claims.claim();
    expect(await snapshot.run(owner!)).toBe('done');
    expect(await jobRow(jobId)).toMatchObject({
      snapshot_done: true,
      total_count: CAP,
      error: 'snapshot truncated at cap',
    });

    await expireLease(jobId); // the worker dies; a new attempt must not erase the note
    const again = await claims.claim();
    expect(again?.token).toBe(2);
    expect((await jobRow(jobId)).error).toBe('snapshot truncated at cap');
    expect(await workerServices(cfg).moves.processJob(again!)).toBe('completed');
    expect(await jobRow(jobId)).toMatchObject({
      status: 'completed',
      moved_count: CAP,
      error: 'snapshot truncated at cap',
    });
    await assertJobCorrect(jobId);
  });

  it('a stale owner cannot write a snapshot chunk (fenced)', async () => {
    const ws = await createWorkspace();
    await insertOpportunities(ws, 50, { stage: 'qualified' });
    const jobId = await submit(ws, { stage: 'qualified' });
    const { claims, snapshot } = workerServices();
    const owner1 = await claims.claim();
    await expireLease(jobId);
    const owner2 = await claims.claim();
    expect(owner2?.token).toBe(2);

    expect(await snapshot.runChunk(owner1!)).toMatchObject({ outcome: 'lost_lease' });
    expect(await itemIds(jobId)).toEqual([]);
    expect(await jobRow(jobId)).toMatchObject({ total_count: 0, snapshot_cursor: null });

    expect(await snapshot.run(owner2!)).toBe('done');
    expect((await itemIds(jobId)).length).toBe(50);
  });
});
