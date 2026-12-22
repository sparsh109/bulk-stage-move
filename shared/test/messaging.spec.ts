/**
 * Proves the BullMQ dispatch contract (spec §2.2):
 *  - jobId = bulk_job_id gives queue-level dedupe: dispatching the same bulk job twice leaves ONE message;
 *  - removeOnComplete/removeOnFail: once a message is gone, the same bulk job can be dispatched again (the sweep);
 *  - the payload is versioned and validated before a worker acts on it;
 *  - dispatch is bounded by a timeout and fails fast when Redis is down (the API must still answer 202).
 */
import {
  BulkJobDispatcher,
  createBulkQueue,
  createRedisConnection,
  DispatchTimeoutError,
  InvalidPayloadError,
  parseBulkMovePayload,
} from '@bulk/shared/messaging';
import { closeTestQueue, resetQueue, TEST_BULL_PREFIX, testQueue } from './fixtures';

const JOB = '0b9c7e8e-4f7a-4c55-9b1e-1f2d3c4b5a69';
const WS = '11111111-1111-4111-8111-111111111111';

afterAll(closeTestQueue);
beforeEach(resetQueue);

describe('BulkJobDispatcher', () => {
  const dispatcher = () => new BulkJobDispatcher(testQueue(), 1000);

  it('adds one message: jobId = bulk job id, versioned payload, removed on complete/fail', async () => {
    expect(await dispatcher().dispatch(JOB, WS)).toBe('created');
    const job = await testQueue().getJob(JOB);
    expect(job?.name).toBe('bulk-move');
    expect(job?.data).toEqual({ v: 1, bulkJobId: JOB, workspaceId: WS });
    expect(job?.opts).toMatchObject({ jobId: JOB, removeOnComplete: true, removeOnFail: true });
  });

  it('is idempotent by jobId: a second dispatch is a no-op and leaves one message', async () => {
    const d = dispatcher();
    expect(await d.dispatch(JOB, WS)).toBe('created');
    expect(await d.dispatch(JOB, WS)).toBe('exists');
    // Even concurrent dispatches (both may see "absent") end with a single message: BullMQ dedupes by jobId.
    await Promise.all(Array.from({ length: 10 }, () => d.dispatch(JOB, WS)));
    expect(await testQueue().count()).toBe(1);
  });

  it('can dispatch the same bulk job again once its message is gone (what the sweep relies on)', async () => {
    const d = dispatcher();
    await d.dispatch(JOB, WS);
    await (await testQueue().getJob(JOB))!.remove();
    expect(await d.dispatch(JOB, WS)).toBe('created');
    expect(await testQueue().count()).toBe(1);
  });

  it('rejects with DispatchTimeoutError when the queue does not answer in time', async () => {
    const hung = { getJob: () => new Promise<undefined>(() => undefined), add: jest.fn() };
    const started = Date.now();
    await expect(new BulkJobDispatcher(hung, 50).dispatch(JOB, WS)).rejects.toBeInstanceOf(
      DispatchTimeoutError,
    );
    expect(Date.now() - started).toBeLessThan(1000);
    expect(hung.add).not.toHaveBeenCalled();
  });

  it('fails fast (within the timeout) when Redis is unreachable', async () => {
    // Nothing listens on port 1. The producer connection has no offline queue, so commands fail instead of
    // waiting for a reconnect.
    const connection = createRedisConnection('redis://localhost:1/0', 'producer');
    const queue = createBulkQueue(connection, TEST_BULL_PREFIX);
    queue.on('error', () => undefined); // expected connection errors
    try {
      const started = Date.now();
      await expect(new BulkJobDispatcher(queue, 500).dispatch(JOB, WS)).rejects.toThrow();
      expect(Date.now() - started).toBeLessThan(1500);
    } finally {
      await queue.close().catch(() => undefined);
      connection.disconnect();
    }
  });
});

describe('createRedisConnection', () => {
  it('retries forever, at most 2 s apart, so dispatch recovers soon after a long Redis outage', () => {
    for (const role of ['producer', 'worker'] as const) {
      const c = createRedisConnection('redis://localhost:1/0', role);
      c.disconnect();
      const retry = c.options.retryStrategy!;
      expect(retry(1)).toBeGreaterThan(0);
      expect(retry(1000)).toBe(2000); // never gives up (a number, not null) and never waits longer
    }
  });
});

describe('parseBulkMovePayload', () => {
  it('accepts a v1 payload', () => {
    expect(parseBulkMovePayload({ v: 1, bulkJobId: JOB, workspaceId: WS })).toEqual({
      v: 1,
      bulkJobId: JOB,
      workspaceId: WS,
    });
  });

  it.each([
    ['null', null],
    ['a string', 'x'],
    ['an unknown version', { v: 2, bulkJobId: JOB, workspaceId: WS }],
    ['a missing job id', { v: 1, workspaceId: WS }],
    ['a non-uuid job id', { v: 1, bulkJobId: 'abc', workspaceId: WS }],
    ['a non-uuid workspace id', { v: 1, bulkJobId: JOB, workspaceId: 42 }],
  ])('rejects %s', (_label, data) => {
    expect(() => parseBulkMovePayload(data)).toThrow(InvalidPayloadError);
  });
});
