import { Queue } from 'bullmq';
import { Redis } from 'ioredis';
import { AppError } from '../utils/errors';
import { isUuid } from '../utils/uuid';

/**
 * BullMQ dispatch of bulk jobs (spec §2.2).
 * A message only tells a worker that a bulk job exists. It never grants ownership: only a successful claim in
 * Postgres (lease + fencing token) does, so a lost, duplicated or late message is always safe.
 */
export const BULK_QUEUE = 'bulk-jobs';
export const BULK_JOB_NAME = 'bulk-move';

/** Versioned so a worker can reject a message from a newer producer instead of misreading it. */
export interface BulkMovePayload {
  v: 1;
  bulkJobId: string;
  workspaceId: string;
}

export class InvalidPayloadError extends AppError {
  constructor(message: string) {
    super(400, 'INVALID_QUEUE_PAYLOAD', message);
  }
}

export class DispatchTimeoutError extends AppError {
  constructor(timeoutMs: number) {
    super(503, 'DISPATCH_TIMEOUT', `dispatch did not complete within ${timeoutMs} ms`);
  }
}

export function parseBulkMovePayload(data: unknown): BulkMovePayload {
  if (typeof data !== 'object' || data === null) throw new InvalidPayloadError('payload must be an object');
  const p = data as Record<string, unknown>;
  if (p.v !== 1) throw new InvalidPayloadError(`unsupported payload version: ${String(p.v)}`);
  if (!isUuid(p.bulkJobId)) throw new InvalidPayloadError('bulkJobId must be a uuid');
  if (!isUuid(p.workspaceId)) throw new InvalidPayloadError('workspaceId must be a uuid');
  return { v: 1, bulkJobId: p.bulkJobId, workspaceId: p.workspaceId };
}

/**
 * - worker: BullMQ blocks on this connection, which requires maxRetriesPerRequest: null (commands wait for a
 *   reconnect instead of failing, so a Redis restart does not kill the worker).
 * - producer (API, sweep): no offline queue, so while Redis is down a dispatch fails at once instead of piling
 *   up in memory; Postgres already holds the job and the sweep dispatches it later.
 */
export function createRedisConnection(url: string, role: 'producer' | 'worker'): Redis {
  return role === 'worker'
    ? new Redis(url, { maxRetriesPerRequest: null, retryStrategy: reconnectDelay })
    : new Redis(url, { maxRetriesPerRequest: 1, enableOfflineQueue: false, retryStrategy: reconnectDelay });
}

/**
 * Reconnect forever, at most 2 s apart. The default back-off keeps growing during an outage (5 s and more), so
 * after a long Redis outage dispatches kept failing for seconds after Redis was back (jobs then waited for the
 * sweep). Capped, the API and workers are usable again within 2 s of Redis returning.
 */
export const reconnectDelay = (attempt: number): number => Math.min(100 * attempt, 2000);

export function createBulkQueue(connection: Redis, prefix: string): Queue {
  return new Queue(BULK_QUEUE, { connection, prefix });
}

/** The two queue calls the dispatcher needs (a BullMQ Queue in production, a fake in unit tests). */
export interface DispatchQueue {
  getJob(id: string): Promise<unknown>;
  add(name: string, data: BulkMovePayload, opts: object): Promise<unknown>;
}

export type DispatchResult = 'created' | 'exists';

export class BulkJobDispatcher {
  constructor(
    private readonly queue: DispatchQueue,
    private readonly timeoutMs: number,
  ) {}

  /**
   * Idempotent: jobId = bulk job id, so BullMQ ignores an add for an id it already holds (waiting, delayed or
   * active). removeOnComplete/removeOnFail delete the message when it is done, so the same bulk job can be
   * dispatched again later (the sweep relies on this). Rejects on timeout or a Redis error; callers decide
   * whether that matters (the API logs and still answers 202).
   */
  dispatch(bulkJobId: string, workspaceId: string): Promise<DispatchResult> {
    let timer: NodeJS.Timeout | undefined;
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new DispatchTimeoutError(this.timeoutMs)), this.timeoutMs);
    });
    return Promise.race([this.send(bulkJobId, workspaceId), timeout]).finally(() => clearTimeout(timer));
  }

  private async send(bulkJobId: string, workspaceId: string): Promise<DispatchResult> {
    // The lookup only REPORTS whether a message was created (the sweep logs it). Correctness does not depend on
    // it: two concurrent dispatches may both see "absent", and BullMQ's jobId dedupe still keeps one message.
    if (await this.queue.getJob(bulkJobId)) return 'exists';
    const payload: BulkMovePayload = { v: 1, bulkJobId, workspaceId };
    await this.queue.add(BULK_JOB_NAME, payload, {
      jobId: bulkJobId,
      removeOnComplete: true,
      removeOnFail: true,
    });
    return 'created';
  }
}
