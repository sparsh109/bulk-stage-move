/**
 * Proves the test Redis is usable for BullMQ dispatch: a job added to the queue is delivered to a Worker with its
 * data and id intact, and resetQueue() empties the queue between tests.
 */
import { Job, Worker } from 'bullmq';
import {
  closeTestQueue,
  newTestRedis,
  resetQueue,
  TEST_BULL_PREFIX,
  TEST_QUEUE_NAME,
  testQueue,
} from './fixtures';

afterAll(closeTestQueue);
beforeEach(resetQueue);

it('round-trips a queue job to a worker (id and data intact)', async () => {
  const connection = newTestRedis();
  const received = new Promise<Job>((resolve) => {
    const worker = new Worker(
      TEST_QUEUE_NAME,
      async (job) => {
        resolve(job);
        return 'ok';
      },
      { connection, prefix: TEST_BULL_PREFIX },
    );
    worker.on('completed', () => void worker.close().then(() => connection.quit()));
  });
  await testQueue().add('ping', { hello: 'world' }, { jobId: 'round-trip-1', removeOnComplete: true });

  const job = await received;
  expect(job.id).toBe('round-trip-1');
  expect(job.name).toBe('ping');
  expect(job.data).toEqual({ hello: 'world' });
});

it('resetQueue removes every job of the test queue', async () => {
  await testQueue().add('ping', {}, { jobId: 'job-left-over' });
  await testQueue().add('ping', {}, { jobId: 'job-delayed', delay: 60_000 });
  expect(await testQueue().count()).toBe(2);
  await resetQueue();
  expect(await testQueue().count()).toBe(0);
  expect(await testQueue().getJob('job-left-over')).toBeUndefined();
});
