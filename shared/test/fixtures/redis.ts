import { Queue } from 'bullmq';
import { Redis } from 'ioredis';
import { BULK_QUEUE } from '../../src/messaging';
import { TEST_BULL_PREFIX, TEST_REDIS_URL } from './env';

/**
 * Test Redis. Tests use their own logical database (TEST_REDIS_URL, default DB 2) AND their own key prefix, and
 * only ever obliterate their own queue: a developer's Redis may hold other data, so FLUSHDB is never used.
 */
export { BULK_QUEUE as TEST_QUEUE_NAME } from '../../src/messaging';

let connection: Redis | undefined;
let queue: Queue | undefined;

/** A client for tests (BullMQ requires maxRetriesPerRequest: null on connections it blocks on). */
export function newTestRedis(): Redis {
  return new Redis(TEST_REDIS_URL, { maxRetriesPerRequest: null });
}

/** The test run's queue, created lazily so test files that never touch Redis open no connection. */
export function testQueue(): Queue {
  if (!queue) {
    connection = newTestRedis();
    queue = new Queue(BULK_QUEUE, { connection, prefix: TEST_BULL_PREFIX });
  }
  return queue;
}

/** Remove every job of the test queue (all states, also active ones left by a killed worker). */
export async function resetQueue(): Promise<void> {
  await testQueue().obliterate({ force: true });
}

export async function closeTestQueue(): Promise<void> {
  const q = queue;
  const c = connection;
  queue = undefined;
  connection = undefined;
  if (q) await q.close();
  if (c) await c.quit();
}
