/**
 * Proves crash recovery and graceful hand-over end to end with BullMQ dispatch (spec §2.4, §2.5), using REAL
 * worker processes and no manual claims:
 *  - SIGKILL mid-move and mid-snapshot: the dead worker stops renewing its BullMQ lock; a stalled check
 *    redelivers the message to another worker, which re-checks until the dead worker's DB lease expires, then
 *    claims with a new token and resumes from the pending items / snapshot cursor. assertJobCorrect proves no
 *    item was moved twice or lost.
 *  - SIGTERM mid-job: exit 0, the lease is released and the message re-queued, so another worker finishes the
 *    job WITHOUT waiting for the (long) lease.
 *  - Redis restarted during a job: the worker reconnects, the job completes, and the worker keeps serving.
 *  - Redis down LONGER than the BullMQ lock: the message may be redelivered while its owner is still working;
 *    the redelivery sees a live DB lease and only re-checks, so the job is still moved exactly once.
 */
import { BulkJobDispatcher, createBulkQueue, createRedisConnection } from '@bulk/shared/messaging';
import {
  assertJobCorrect,
  closeTestPool,
  createWorkspace,
  insertOpportunities,
  jobRow,
  resetDb,
  TEST_BULL_PREFIX,
  waitFor,
} from '@bulk/shared/fixtures';
import request from 'supertest';
import { buildTestApp } from '../helpers/api';
import { startRedisServer } from '../helpers/redis-server';
import { SpawnedWorker, spawnWorker } from '../helpers/worker-process';

const workers: SpawnedWorker[] = [];
const spawn = (env: Record<string, string>) => {
  const w = spawnWorker(env);
  workers.push(w);
  return w;
};
beforeEach(resetDb);
afterEach(async () => {
  for (const w of workers.splice(0)) {
    if (w.child.exitCode === null && w.child.signalCode === null) {
      w.child.kill('SIGKILL');
      await w.exited;
    }
  }
});
afterAll(closeTestPool);

async function submit(n: number, app = buildTestApp()) {
  const ws = await createWorkspace();
  await insertOpportunities(ws, n, { stage: 'qualified' });
  const r = await request(app)
    .post('/bulk-jobs')
    .set('X-Workspace-Id', ws)
    .send({ filter: { stage: 'qualified' }, targetStage: 'proposal_sent' });
  expect(r.status).toBe(202);
  return { ws, jobId: r.body.jobId as string };
}

it('SIGKILL mid-move: another worker gets the redelivered message, waits out the lease and resumes', async () => {
  const { jobId } = await submit(2000);
  const doomed = spawn({ CRASH_AFTER_BATCHES: '3' });
  expect((await doomed.exited).signal).toBe('SIGKILL');
  expect(await jobRow(jobId)).toMatchObject({ status: 'processing', moved_count: 300, attempt_count: 1 });

  const killedAt = Date.now();
  spawn({});
  await waitFor(async () => (await jobRow(jobId)).status === 'completed', 30000);
  // BULLMQ_LOCK_MS 2 s + stalled check 1 s, LEASE_SECONDS 2 s: well under 30 s.
  expect(Date.now() - killedAt).toBeLessThan(30000);
  expect(await jobRow(jobId)).toMatchObject({ moved_count: 2000, attempt_count: 2 });
  await assertJobCorrect(jobId);
});

it('SIGKILL mid-snapshot: another worker resumes the snapshot from the cursor and finishes the job', async () => {
  const { jobId } = await submit(1000);
  const doomed = spawn({ SNAPSHOT_CHUNK_SIZE: '100', CRASH_DURING_SNAPSHOT_AFTER_CHUNKS: '2' });
  expect((await doomed.exited).signal).toBe('SIGKILL');
  expect(await jobRow(jobId)).toMatchObject({ snapshot_done: false, total_count: 200, attempt_count: 1 });

  spawn({ SNAPSHOT_CHUNK_SIZE: '100' });
  await waitFor(async () => (await jobRow(jobId)).status === 'completed', 30000);
  expect(await jobRow(jobId)).toMatchObject({ total_count: 1000, moved_count: 1000, attempt_count: 2 });
  await assertJobCorrect(jobId);
});

it('SIGTERM mid-job: exit 0, message re-queued; another worker finishes without waiting for the lease', async () => {
  const LONG_LEASE = { LEASE_SECONDS: '60' }; // waiting for it would blow the 30 s budget below
  const { jobId } = await submit(2000);
  const first = spawn({ ...LONG_LEASE, BATCH_PAUSE_MS: '100' });
  await waitFor(async () => (await jobRow(jobId)).moved_count >= 200, 30000);
  first.child.kill('SIGTERM');
  expect(await first.exited).toEqual({ code: 0, signal: null });
  const j = await jobRow(jobId);
  expect(j.locked_until.getTime()).toBeLessThanOrEqual(Date.now()); // released
  expect(j.moved_count % 100).toBe(0);

  const handedOverAt = Date.now();
  spawn(LONG_LEASE);
  await waitFor(async () => (await jobRow(jobId)).status === 'completed', 30000);
  expect(Date.now() - handedOverAt).toBeLessThan(30000);
  expect((await jobRow(jobId)).attempt_count).toBe(2);
  await assertJobCorrect(jobId);
});

it.each([
  ['restarted', 0],
  ['down longer than the BullMQ lock (2 s)', 4000],
])(
  'Redis %s during a job: the worker reconnects, the job completes and later jobs still run',
  async (_label, downMs) => {
    const redis = await startRedisServer();
    const producer = createRedisConnection(redis.url, 'producer');
    const queue = createBulkQueue(producer, TEST_BULL_PREFIX);
    queue.on('error', () => undefined); // expected while Redis is down
    try {
      const app = buildTestApp({}, { dispatcher: new BulkJobDispatcher(queue, 1000) });
      const { jobId } = await submit(3000, app);
      // WORKER_CONCURRENCY 2: a redelivered message can be picked up while the first processor still works.
      const w = spawn({ REDIS_URL: redis.url, BATCH_PAUSE_MS: '100', WORKER_CONCURRENCY: '2' });
      await waitFor(async () => (await jobRow(jobId)).moved_count >= 300, 30000);

      await redis.restart(downMs); // Redis goes away and comes back (AOF: queue state survives)
      await waitFor(async () => (await jobRow(jobId)).status === 'completed', 60000);
      expect((await jobRow(jobId)).attempt_count).toBe(1); // never re-claimed: the owner kept its DB lease
      await assertJobCorrect(jobId);

      // Reconnects are at most 2 s apart however long the outage was, so the API's producer is usable again soon.
      await waitFor(async () => producer.status === 'ready', 5000);
      // The worker is still alive and its blocking connection works again: a new job, dispatched by the API, is
      // picked up well before a sweep round (SWEEP_INTERVAL_MS 30 s) could explain it.
      expect(w.child.exitCode).toBeNull();
      const next = await submit(200, app);
      await waitFor(async () => (await jobRow(next.jobId)).status === 'completed', 10000);
      await assertJobCorrect(next.jobId);
    } finally {
      await queue.close().catch(() => undefined);
      producer.disconnect();
      for (const w of workers.splice(0)) {
        w.child.kill('SIGKILL');
        await w.exited;
      }
      await redis.stop();
    }
  },
);
