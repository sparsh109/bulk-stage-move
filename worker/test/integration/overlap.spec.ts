/**
 * Proves: two bulk jobs with overlapping filters (different hashes, both accepted) never double-move a
 * record. One job runs per workspace at a time and each job snapshots when it starts, so the second job's
 * snapshot is read after the first job moved the overlap into the target stage — those rows no longer match
 * (`stage <> target`) and are not even snapshotted. (Rows changed after their chunk was read are caught by
 * the version guard instead: concurrent-edit.spec.)
 */
import type { Express } from 'express';
import request from 'supertest';
import type { Pool } from 'pg';
import {
  assertJobCorrect,
  closeTestPool,
  createWorkspace,
  insertOpportunities,
  jobRow,
  resetDb,
  testPool,
} from '@bulk/shared/fixtures';
import { buildTestApp } from '../helpers/api';
import { runToCompletion, workerCfg, workerServices } from '../helpers/worker';

const claimJob = (c = workerCfg()) => workerServices(c).claims.claim();

let app: Express;
let pool: Pool;
beforeAll(() => {
  app = buildTestApp();
  pool = testPool();
});
afterAll(closeTestPool);
beforeEach(resetDb);

it('overlapping date ranges: each overlapping opportunity gets exactly one bulk transition', async () => {
  const ws = await createWorkspace();
  await insertOpportunities(ws, 300, { createdAt: '2025-01-10T00:00:00Z' }); // only job 1
  const overlap = await insertOpportunities(ws, 200, { createdAt: '2025-02-10T00:00:00Z' }); // both
  await insertOpportunities(ws, 400, { createdAt: '2025-03-10T00:00:00Z' }); // only job 2

  const submit = (from: string, to: string) =>
    request(app)
      .post('/bulk-jobs')
      .set('X-Workspace-Id', ws)
      .send({ filter: { createdFrom: from, createdTo: to }, targetStage: 'negotiation' });
  const j1 = await submit('2025-01-01T00:00:00Z', '2025-03-01T00:00:00Z');
  const j2 = await submit('2025-02-01T00:00:00Z', '2025-04-01T00:00:00Z');
  expect([j1.body.totalCount, j2.body.totalCount]).toEqual([500, 600]);
  expect(j1.body.jobId).not.toBe(j2.body.jobId);

  const cfg = workerCfg();
  for (const expected of [j1.body.jobId, j2.body.jobId]) {
    const c = await claimJob(cfg);
    expect(c?.id).toBe(expected); // one running job per workspace → strictly sequential, oldest first
    expect(await runToCompletion(c!, cfg)).toBe('completed');
  }

  expect(await jobRow(j1.body.jobId)).toMatchObject({ moved_count: 500, skipped_count: 0 });
  // Submit counted 600 for job 2; by the time its snapshot ran, the overlap had already moved.
  expect(await jobRow(j2.body.jobId)).toMatchObject({ total_count: 400, moved_count: 400, skipped_count: 0 });

  const perOpp = await pool.query(
    `SELECT opportunity_id, count(*)::int AS n FROM opportunity_transitions
     WHERE source = 'bulk' AND opportunity_id = ANY($1::uuid[]) GROUP BY opportunity_id`,
    [overlap],
  );
  expect(perOpp.rows).toHaveLength(200);
  expect(perOpp.rows.every((r) => r.n === 1)).toBe(true);
  const firstJobOnly = await pool.query(
    `SELECT count(*)::int AS n FROM opportunity_transitions WHERE opportunity_id = ANY($1::uuid[]) AND bulk_job_id <> $2`,
    [overlap, j1.body.jobId],
  );
  expect(firstJobOnly.rows[0].n).toBe(0);

  await assertJobCorrect(j1.body.jobId);
  await assertJobCorrect(j2.body.jobId);
});
