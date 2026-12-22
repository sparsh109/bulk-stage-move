/**
 * Proves: manual edits are never overwritten by a bulk job (version guard), deterministically and under
 * real interleaving with concurrent manual moves.
 * The bulk UPDATE only touches rows with `version = expected_version` captured when the row's snapshot chunk
 * was read; a manual move after that bumps version, so the bulk job records `skipped_conflict` instead.
 * Remove the version predicate and the job would silently revert the user's manual move to the bulk target
 * stage. (An edit BEFORE the chunk is read is covered in snapshot.spec: the row is evaluated as edited.)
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
import { claimById, runToCompletion, workerCfg, workerServices } from '../helpers/worker';

let app: Express;
let pool: Pool;
beforeAll(() => {
  app = buildTestApp();
  pool = testPool();
});
afterAll(closeTestPool);
beforeEach(resetDb);

const submit = (ws: string, body: object) =>
  request(app).post('/bulk-jobs').set('X-Workspace-Id', ws).send(body);
const manualMove = (ws: string, id: string, toStage: string) =>
  request(app).patch(`/opportunities/${id}/stage`).set('X-Workspace-Id', ws).send({ toStage });

describe('concurrent edits — deterministic', () => {
  it('opportunities moved manually after the snapshot are skipped, keep the manual stage', async () => {
    const ws = await createWorkspace();
    const ids = await insertOpportunities(ws, 2000, { stage: 'qualified' });
    const job = await submit(ws, { filter: { stage: 'qualified' }, targetStage: 'proposal_sent' });
    expect(job.status).toBe(202);
    const jobId = job.body.jobId;

    const { snapshot } = workerServices();
    const claimed = await claimById(jobId);
    expect(await snapshot.run(claimed!)).toBe('done'); // versions captured here

    const edited = ids.slice(500, 510);
    for (const id of edited) expect((await manualMove(ws, id, 'negotiation')).status).toBe(200);

    expect(await runToCompletion(claimed!, workerCfg())).toBe('completed');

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

describe('concurrent edits — race', () => {
  it('manual moves fired while the job runs always win; bulk never lands after a manual move', async () => {
    const ws = await createWorkspace();
    const ids = await insertOpportunities(ws, 2000, { stage: 'qualified' });
    const job = await submit(ws, { filter: { stage: 'qualified' }, targetStage: 'proposal_sent' });
    const jobId = job.body.jobId as string;
    const cfg = workerCfg({ BATCH_SIZE: 50 });

    const { moves, snapshot } = workerServices(cfg);
    const claimed = await claimById(jobId, cfg);
    expect(await snapshot.run(claimed!)).toBe('done');
    let done = false;
    const run = moves.processJob(claimed!).finally(() => {
      done = true;
    });

    // 4 concurrent "users" hammering random snapshot items until the job finishes.
    const targets = ['negotiation', 'on_hold', 'contacted', 'closed_lost'];
    let manualCount = 0;
    const users = Array.from({ length: 4 }, async (_, u) => {
      while (!done) {
        const id = ids[Math.floor(Math.random() * ids.length)];
        const r = await manualMove(ws, id, targets[(u + manualCount) % targets.length]);
        expect(r.status).toBe(200);
        manualCount++;
      }
    });
    expect(await run).toBe('completed');
    await Promise.all(users);
    expect(manualCount).toBeGreaterThan(20);

    // Ordering uses the transition identity `id`, assigned at INSERT time while the row lock is held
    // (created_at = now() is the transaction START time and can invert under lock waits).
    const violations = await pool.query(
      `SELECT count(*)::int AS n FROM opportunity_transitions b
       WHERE b.bulk_job_id = $1
         AND EXISTS (SELECT 1 FROM opportunity_transitions m
                     WHERE m.opportunity_id = b.opportunity_id AND m.source = 'manual' AND m.id < b.id)`,
      [jobId],
    );
    expect(violations.rows[0].n).toBe(0);

    // Final stage of every touched opportunity = its latest transition's to_stage.
    const mismatched = await pool.query(
      `SELECT count(*)::int AS n FROM opportunities o
       JOIN LATERAL (SELECT to_stage FROM opportunity_transitions t WHERE t.opportunity_id = o.id
                     ORDER BY t.id DESC LIMIT 1) last ON true
       WHERE o.workspace_id = $1 AND o.stage <> last.to_stage`,
      [ws],
    );
    expect(mismatched.rows[0].n).toBe(0);

    const j = await jobRow(jobId);
    expect(j.moved_count + j.skipped_count).toBe(2000);
    expect(j.skipped_count).toBeGreaterThan(0);
    await assertJobCorrect(jobId);
  });
});
