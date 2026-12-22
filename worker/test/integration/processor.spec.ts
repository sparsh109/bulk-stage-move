/**
 * Proves the BullMQ processor (spec §2.4) through a real queue and a real BullMQ Worker. A message only says
 * "this job exists"; Postgres decides who owns it. Each outcome maps to one queue action:
 *  - claimed → snapshot + moves run inside the processor → completed, message removed;
 *  - unknown job, terminal job, invalid payload → message dropped, nothing written;
 *  - blocked by another running job of the workspace, or a live lease held by another owner → message delayed
 *    (re-checked later; no attempt is consumed and the lease is never stolen);
 *  - attempt cap exceeded → job failed, message dropped;
 *  - non-transient error → recorded, lease released, message delayed with back-off, next attempt completes;
 *  - graceful shutdown → current batch commits, lease released, message re-queued for immediate pickup.
 * Also (spec §2.7): a blocked workspace never holds up jobs of other workspaces.
 */
import { randomUUID } from 'node:crypto';
import {
  assertJobCorrect,
  closeTestPool,
  createWorkspace,
  insertJob,
  insertOpportunities,
  jobRow,
  resetDb,
  testPool,
  testQueue,
  waitFor,
} from '@bulk/shared/fixtures';
import { BULK_JOB_NAME, BulkJobDispatcher } from '@bulk/shared/messaging';
import {
  captureLogger,
  claimById,
  RunningConsumer,
  runToCompletion,
  startConsumer,
  workerCfg,
} from '../helpers/worker';

const cfg = workerCfg({ MAX_ATTEMPTS: 3 });
const consumers: RunningConsumer[] = [];
const start = (...args: Parameters<typeof startConsumer>) => {
  const c = startConsumer(...args);
  consumers.push(c);
  return c;
};

beforeEach(resetDb);
afterEach(async () => {
  await Promise.all(consumers.splice(0).map((c) => c.stop()));
});
afterAll(closeTestPool);

const dispatch = (id: string, ws: string) => new BulkJobDispatcher(testQueue(), 1000).dispatch(id, ws);
/** 'gone' once the message was removed (completed or dropped). */
const messageState = async (id: string) => {
  const m = await testQueue().getJob(id);
  return m ? await m.getState() : 'gone';
};
async function jobIn(ws: string, n: number) {
  return insertJob(ws, await insertOpportunities(ws, n, { stage: 'qualified' }));
}

it('claimed: the job is snapshotted, moved and completed inside the processor; the message is removed', async () => {
  const ws = await createWorkspace();
  const jobId = await jobIn(ws, 250);
  start(cfg);
  await dispatch(jobId, ws);
  await waitFor(async () => (await jobRow(jobId)).status === 'completed', 20000);
  expect(await jobRow(jobId)).toMatchObject({ moved_count: 250, attempt_count: 1 });
  await assertJobCorrect(jobId);
  await waitFor(async () => (await messageState(jobId)) === 'gone', 5000);
});

it('unknown job: the message is dropped with a warning', async () => {
  const { logger, lines } = captureLogger();
  const ws = await createWorkspace();
  const ghost = randomUUID();
  start(cfg, { logger });
  await dispatch(ghost, ws);
  await waitFor(async () => (await messageState(ghost)) === 'gone', 5000);
  expect(lines.find((l) => l.msg === 'message for an unknown bulk job; dropped')).toMatchObject({
    level: 40,
    jobId: ghost,
  });
});

it('terminal job: a message for a completed or failed job is dropped and the job is not touched', async () => {
  const ws = await createWorkspace();
  const done = await jobIn(ws, 5);
  const failed = await jobIn(ws, 5);
  await testPool().query(`UPDATE bulk_jobs SET status = 'completed', completed_at = now() WHERE id = $1`, [
    done,
  ]);
  await testPool().query(`UPDATE bulk_jobs SET status = 'failed', completed_at = now() WHERE id = $1`, [
    failed,
  ]);
  start(cfg);
  await dispatch(done, ws);
  await dispatch(failed, ws);
  await waitFor(async () => (await messageState(done)) === 'gone' && (await messageState(failed)) === 'gone');
  expect(await jobRow(done)).toMatchObject({ status: 'completed', attempt_count: 0 });
  expect(await jobRow(failed)).toMatchObject({ status: 'failed', attempt_count: 0 });
});

it('invalid payload: the message is dropped with an error and nothing is claimed', async () => {
  const { logger, lines } = captureLogger();
  start(cfg, { logger });
  await testQueue().add(
    BULK_JOB_NAME,
    { v: 2, bulkJobId: 'x' },
    { jobId: 'bad-payload', removeOnComplete: true },
  );
  await waitFor(async () => (await messageState('bad-payload')) === 'gone', 5000);
  expect(lines.find((l) => l.msg === 'invalid queue message; dropped')).toMatchObject({ level: 50 });
});

it('blocked: a job queued behind a running job of its workspace is delayed (not claimed) and runs once it is free', async () => {
  const ws = await createWorkspace();
  const a1 = await jobIn(ws, 50);
  const a2 = await jobIn(ws, 50);
  const owner = await claimById(a1, cfg); // another worker is running a1
  expect(owner).not.toBeNull();

  start(cfg);
  await dispatch(a2, ws);
  await waitFor(async () => (await messageState(a2)) === 'delayed', 5000);
  expect(await jobRow(a2)).toMatchObject({ status: 'queued', attempt_count: 0 }); // no attempt consumed

  expect(await runToCompletion(owner!, cfg)).toBe('completed'); // the workspace is free again
  await waitFor(async () => (await jobRow(a2)).status === 'completed', 10000);
  expect((await jobRow(a2)).attempt_count).toBe(1);
  await assertJobCorrect(a2);
});

it('live lease: a redelivered job whose owner still holds the lease is delayed, never stolen; claimed after expiry', async () => {
  const ws = await createWorkspace();
  const jobId = await jobIn(ws, 50);
  const owner = await claimById(jobId, cfg); // token 1, lease LEASE_SECONDS (2 s) — e.g. a worker that just died
  expect(owner?.token).toBe(1);

  start(cfg);
  await dispatch(jobId, ws);
  await waitFor(async () => (await messageState(jobId)) === 'delayed', 5000);
  expect(await jobRow(jobId)).toMatchObject({ status: 'processing', attempt_count: 1 }); // not stolen

  // Nobody renews the lease; once it expires a re-check claims the job with a NEW token and finishes it.
  await waitFor(async () => (await jobRow(jobId)).status === 'completed', 15000);
  expect((await jobRow(jobId)).attempt_count).toBe(2);
  await assertJobCorrect(jobId);
});

it('attempt cap: a message for a job past MAX_ATTEMPTS fails the job and is dropped', async () => {
  const ws = await createWorkspace();
  const jobId = await jobIn(ws, 5);
  await testPool().query(
    `UPDATE bulk_jobs SET status = 'processing', attempt_count = $2, locked_until = now() - interval '1 second'
     WHERE id = $1`,
    [jobId, cfg.MAX_ATTEMPTS],
  );
  start(cfg);
  await dispatch(jobId, ws);
  await waitFor(async () => (await jobRow(jobId)).status === 'failed', 5000);
  expect(await jobRow(jobId)).toMatchObject({ error: 'max attempts exceeded', locked_until: null });
  await waitFor(async () => (await messageState(jobId)) === 'gone', 5000);
});

it('non-transient error: recorded, lease released, message delayed with back-off; the next attempt completes', async () => {
  const ws = await createWorkspace();
  const jobId = await jobIn(ws, 300);
  let calls = 0;
  const hooks = {
    batch: {
      beforeCommit: () => {
        if (++calls === 2) throw new Error('boom'); // batch 2 of attempt 1 fails (rolled back)
      },
    },
  };
  start(cfg, { hooks });
  await dispatch(jobId, ws);
  await waitFor(async () => (await jobRow(jobId)).error === 'boom', 10000);
  const j = await jobRow(jobId);
  expect(j).toMatchObject({ status: 'processing', moved_count: 100, attempt_count: 1 });
  expect(j.locked_until.getTime()).toBeLessThanOrEqual(Date.now()); // released, not left to expire
  expect(await messageState(jobId)).toBe('delayed');

  await waitFor(async () => (await jobRow(jobId)).status === 'completed', 15000);
  expect(await jobRow(jobId)).toMatchObject({ attempt_count: 2, moved_count: 300, error: null });
  await assertJobCorrect(jobId);
});

it('graceful shutdown: the batch commits, the lease is released, the message is re-queued and picked up at once', async () => {
  // A long lease: if the next consumer had to wait for it, this test would time out.
  const slow = workerCfg({ BATCH_PAUSE_MS: 100, LEASE_SECONDS: 60 });
  const ws = await createWorkspace();
  const jobId = await jobIn(ws, 2000);
  const first = start(slow);
  await dispatch(jobId, ws);
  await waitFor(async () => (await jobRow(jobId)).moved_count >= 200, 20000);

  await first.stop();
  const j = await jobRow(jobId);
  expect(j.status).toBe('processing');
  expect(j.moved_count % 100).toBe(0); // only whole batches
  expect(j.locked_until.getTime()).toBeLessThanOrEqual(Date.now());
  expect(['delayed', 'waiting']).toContain(await messageState(jobId)); // handed back, not lost

  const handedOverAt = Date.now();
  start(workerCfg({ LEASE_SECONDS: 60 }));
  await waitFor(async () => (await jobRow(jobId)).status === 'completed', 20000);
  expect((await jobRow(jobId)).attempt_count).toBe(2);
  expect(Date.now() - handedOverAt).toBeLessThan(20000); // far below the 60 s lease
  await assertJobCorrect(jobId);
});

it('a blocked workspace job does not block jobs of other workspaces (one slot)', async () => {
  const a = await createWorkspace('A');
  const b = await createWorkspace('B');
  const a1 = await jobIn(a, 20);
  const a2 = await jobIn(a, 20);
  const b1 = await jobIn(b, 20);
  expect(await claimById(a1, cfg)).not.toBeNull(); // A is busy elsewhere

  start(workerCfg({ WORKER_CONCURRENCY: 1 }));
  await dispatch(a2, a); // first in the queue, but blocked
  await dispatch(b1, b);
  await waitFor(async () => (await jobRow(b1)).status === 'completed', 10000);
  expect(await jobRow(a2)).toMatchObject({ status: 'queued', attempt_count: 0 });
  expect(await messageState(a2)).toBe('delayed');
});
