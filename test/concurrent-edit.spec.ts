/**
 * Proves: manual edits are never overwritten by a bulk job (version guard).
 * The bulk UPDATE only touches rows with `version = expected_version` captured at snapshot time; a manual
 * move bumps version, so the bulk job records `skipped_conflict` instead. Remove the version predicate and
 * the job would silently revert the user's manual move to the bulk target stage.
 */
import { INestApplication } from '@nestjs/common';
import request from 'supertest';
import { Pool } from 'pg';
import { claimJob } from '../apps/worker/src/job-claimer';
import { createTestApp } from './helpers/app';
import { closeTestPool, resetDb, testPool } from './helpers/db';
import { createWorkspace, insertOpportunities } from './helpers/fixtures';
import { jobRow, runToCompletion, workerCfg } from './helpers/jobs';
import { assertJobCorrect } from './helpers/verify';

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

const submit = (ws: string, body: object) =>
  request(app.getHttpServer()).post('/bulk-jobs').set('X-Workspace-Id', ws).send(body);
const manualMove = (ws: string, id: string, toStage: string) =>
  request(app.getHttpServer())
    .patch(`/opportunities/${id}/stage`)
    .set('X-Workspace-Id', ws)
    .send({ toStage });

describe('concurrent edits — deterministic', () => {
  it('opportunities moved manually after the snapshot are skipped, keep the manual stage', async () => {
    const ws = await createWorkspace();
    const ids = await insertOpportunities(ws, 2000, { stage: 'qualified' });
    const job = await submit(ws, { filter: { stage: 'qualified' }, targetStage: 'proposal_sent' });
    expect(job.status).toBe(202);
    const jobId = job.body.jobId;

    const edited = ids.slice(500, 510);
    for (const id of edited) expect((await manualMove(ws, id, 'negotiation')).status).toBe(200);

    const claimed = await claimJob(pool, workerCfg());
    expect(await runToCompletion(pool, claimed!, workerCfg())).toBe('completed');

    const j = await jobRow(jobId);
    expect(j).toMatchObject({ status: 'completed', total_count: 2000, moved_count: 1990, skipped_count: 10 });

    const editedRows = await pool.query(
      `SELECT o.stage, i.status,
              (SELECT count(*)::int FROM opportunity_transitions t WHERE t.opportunity_id = o.id AND t.source = 'bulk') AS bulk_tr
       FROM opportunities o JOIN bulk_job_items i ON i.opportunity_id = o.id AND i.job_id = $2
       WHERE o.id = ANY($1::uuid[])`,
      [edited, jobId],
    );
    expect(editedRows.rows).toHaveLength(10);
    for (const r of editedRows.rows)
      expect(r).toEqual({ stage: 'negotiation', status: 'skipped_conflict', bulk_tr: 0 });

    const rest = await pool.query(
      `SELECT count(*)::int AS n FROM opportunities WHERE workspace_id = $1 AND stage = 'proposal_sent'`,
      [ws],
    );
    expect(rest.rows[0].n).toBe(1990);
    await assertJobCorrect(jobId);
  });
});
