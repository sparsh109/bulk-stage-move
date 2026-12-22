/**
 * Proves the repository-level guarantees the services build on:
 *  - insertIfAbsent: uq_active_request turns a duplicate active request into `false`, never an error;
 *  - fence: only the current token can renew the lease;
 *  - guardedBulkMove: the version rule — rows changed since the snapshot are not moved and get no transition;
 *  - markBatch: moved vs skipped_conflict.
 */
import { randomUUID } from 'node:crypto';
import {
  closeTestPool,
  createWorkspace,
  insertJob,
  insertOpportunities,
  resetDb,
  testPool,
} from '@bulk/shared/fixtures';
import { BulkJobItemRepository, BulkJobRepository, OpportunityRepository } from '@bulk/shared/repositories';

const jobs = new BulkJobRepository();
const items = new BulkJobItemRepository();
const opps = new OpportunityRepository();

afterAll(closeTestPool);
beforeEach(resetDb);

it('insertIfAbsent dedupes active requests by hash', async () => {
  const ws = await createWorkspace();
  const j = {
    workspaceId: ws,
    requestHash: 'h1',
    filter: { stage: 'qualified' },
    targetStage: 'negotiation',
  };
  expect(await jobs.insertIfAbsent(testPool(), { id: randomUUID(), ...j })).toBe(true);
  expect(await jobs.insertIfAbsent(testPool(), { id: randomUUID(), ...j })).toBe(false);
  expect((await jobs.findActiveByHash(testPool(), ws, 'h1'))?.status).toBe('queued');
});

it('fence renews the lease only for the current token', async () => {
  const ws = await createWorkspace();
  const id = await insertJob(ws, await insertOpportunities(ws, 3));
  const claimed = await jobs.claimById(testPool(), id, 30);
  expect(claimed).toMatchObject({ id, attempt_count: 1 });
  expect(await jobs.fence(testPool(), id, 2, 30)).toBe(false);
  expect(await jobs.fence(testPool(), id, 1, 30)).toBe(true);
});

it('guardedBulkMove moves only unchanged versions and writes their transitions', async () => {
  const ws = await createWorkspace();
  const ids = await insertOpportunities(ws, 3, { stage: 'qualified' });
  const jobId = await insertJob(ws, ids);
  await testPool().query(`UPDATE opportunities SET version = version + 1 WHERE id = $1`, [ids[1]]);

  const moved = await opps.guardedBulkMove(testPool(), {
    workspaceId: ws,
    jobId,
    targetStage: 'negotiation',
    ids,
    fromStages: ['qualified', 'qualified', 'qualified'],
    expectedVersions: [1, 1, 1],
  });
  expect(moved.sort()).toEqual([ids[0], ids[2]].sort());
  const tr = await testPool().query(
    `SELECT opportunity_id FROM opportunity_transitions WHERE bulk_job_id = $1`,
    [jobId],
  );
  expect(tr.rows.map((r) => r.opportunity_id).sort()).toEqual(moved.sort());

  expect(await items.markBatch(testPool(), jobId, ids, moved)).toBe(3);
  const st = await testPool().query(`SELECT opportunity_id, status FROM bulk_job_items WHERE job_id = $1`, [
    jobId,
  ]);
  const byId = Object.fromEntries(st.rows.map((r) => [r.opportunity_id, r.status]));
  expect(byId[ids[1]]).toBe('skipped_conflict');
  expect(byId[ids[0]]).toBe('moved');
});
