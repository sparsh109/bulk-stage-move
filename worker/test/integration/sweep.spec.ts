/**
 * Proves the leader sweep (spec §2.6). A dispatch cannot be written atomically with the DB commit, and Redis can
 * lose data, so the worker periodically re-dispatches what POSTGRES says is claimable:
 *  - a lost dispatch (message gone after submit) is re-dispatched and the job completes;
 *  - re-dispatching a job whose message still exists is a no-op (dedupe by jobId): found > dispatched;
 *  - only one worker sweeps per round (pg_try_advisory_lock held by the leader); leadership moves on when the
 *    leader stops;
 *  - the sweep runs once at worker start, so a restart heals at once instead of after one interval.
 */
import {
  assertJobCorrect,
  closeTestPool,
  createWorkspace,
  insertJob,
  insertOpportunities,
  jobRow,
  resetDb,
  resetQueue,
  testPool,
  testQueue,
  waitFor,
} from '@bulk/shared/fixtures';
import type { Express } from 'express';
import request from 'supertest';
import { buildTestApp } from '../helpers/api';
import { captureLogger, newSweep, RunningConsumer, startConsumer, workerCfg } from '../helpers/worker';

const sweeps: Array<{ stop(): Promise<void> }> = [];
const consumers: RunningConsumer[] = [];
let app: Express;
beforeAll(() => {
  app = buildTestApp();
});
beforeEach(resetDb);
afterEach(async () => {
  await Promise.all(consumers.splice(0).map((c) => c.stop()));
  await Promise.all(sweeps.splice(0).map((s) => s.stop()));
});
afterAll(closeTestPool);

const sweep = (...args: Parameters<typeof newSweep>) => {
  const s = newSweep(...args);
  sweeps.push(s);
  return s;
};
async function submitted(n: number) {
  const ws = await createWorkspace();
  await insertOpportunities(ws, n, { stage: 'qualified' });
  const r = await request(app)
    .post('/bulk-jobs')
    .set('X-Workspace-Id', ws)
    .send({ filter: { stage: 'qualified' }, targetStage: 'proposal_sent' });
  expect(r.status).toBe(202);
  return { ws, jobId: r.body.jobId as string };
}

it('a lost dispatch is re-dispatched by the sweep and the job completes', async () => {
  const { jobId } = await submitted(300);
  await resetQueue(); // Redis lost the message (or the API's dispatch failed after the commit)
  expect(await testQueue().count()).toBe(0);

  consumers.push(startConsumer(workerCfg({ SWEEP_INTERVAL_MS: 200 }), { sweep: true }));
  await waitFor(async () => (await jobRow(jobId)).status === 'completed', 15000);
  await assertJobCorrect(jobId);
});

it('a round dispatches only what is missing: found counts claimable jobs, dispatched counts new messages', async () => {
  const { logger, lines } = captureLogger();
  const a = await submitted(5); // message present
  const b = await submitted(5);
  await (await testQueue().getJob(b.jobId))!.remove(); // message lost

  const s = sweep(workerCfg(), { logger });
  expect(await s.round()).toEqual({ leader: true, found: 2, dispatched: 1 });
  expect(await testQueue().getJob(a.jobId)).toBeDefined();
  expect(await testQueue().getJob(b.jobId)).toBeDefined();
  expect(lines.find((l) => l.msg === 'sweep round')).toMatchObject({ level: 30, found: 2, dispatched: 1 });

  expect(await s.round()).toEqual({ leader: true, found: 2, dispatched: 0 }); // idempotent
});

it('only one worker sweeps per round; leadership moves on when the leader stops', async () => {
  const ws = await createWorkspace();
  await insertJob(ws, await insertOpportunities(ws, 5));
  const first = sweep();
  const second = sweep();

  expect((await first.round()).leader).toBe(true);
  expect(await second.round()).toEqual({ leader: false, found: 0, dispatched: 0 });
  expect((await first.round()).leader).toBe(true); // the leader keeps its lock between rounds

  await first.stop(); // releases the advisory lock (its session ends)
  // The new leader sees the job; its message already exists (the first leader sent it), so nothing new is sent.
  expect(await second.round()).toEqual({ leader: true, found: 1, dispatched: 0 });
});

it('jobs that are not claimable (blocked, live lease, terminal) are never dispatched by the sweep', async () => {
  const ws = await createWorkspace();
  const opps = await insertOpportunities(ws, 9);
  const running = await insertJob(ws, opps.slice(0, 3));
  const behind = await insertJob(ws, opps.slice(3, 6));
  const done = await insertJob(ws, opps.slice(6));
  await testPool().query(
    `UPDATE bulk_jobs SET status = CASE id WHEN $1 THEN 'processing' ELSE 'completed' END,
            attempt_count = 1, locked_until = CASE id WHEN $1 THEN now() + interval '1 minute' END
     WHERE id IN ($1, $2)`,
    [running, done],
  );
  expect(await sweep().round()).toEqual({ leader: true, found: 0, dispatched: 0 });
  expect(await testQueue().getJob(behind)).toBeUndefined();
});

it('the sweep runs at worker start: a job inserted without any message is picked up at once', async () => {
  const ws = await createWorkspace();
  const jobId = await insertJob(ws, await insertOpportunities(ws, 100));
  // A long interval: only the start-up round can explain a quick pickup.
  consumers.push(startConsumer(workerCfg({ SWEEP_INTERVAL_MS: 600_000 }), { sweep: true }));
  await waitFor(async () => (await jobRow(jobId)).status === 'completed', 10000);
  await assertJobCorrect(jobId);
});
