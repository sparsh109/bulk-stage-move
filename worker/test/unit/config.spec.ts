/** Proves: worker config defaults, and the startup check that a batch statement can never outlive its lease. */
import { loadWorkerConfig } from '../../src/config/env';

describe('worker config', () => {
  it('applies documented defaults', () => {
    const c = loadWorkerConfig({});
    expect(c).toMatchObject({
      WORKER_CONCURRENCY: 4,
      WORKER_DB_POOL_MAX: 5,
      BATCH_SIZE: 500,
      BATCH_PAUSE_MS: 50,
      LEASE_SECONDS: 30,
      MAX_ATTEMPTS: 5,
      BATCH_LOCK_TIMEOUT_MS: 2000,
      BATCH_STATEMENT_TIMEOUT_MS: 10000,
      BATCH_MAX_TRANSIENT_RETRIES: 10,
      SHUTDOWN_TIMEOUT_MS: 25000,
      REDIS_URL: 'redis://localhost:6379',
      BULL_PREFIX: 'bulk',
      DISPATCH_TIMEOUT_MS: 1000,
      BULLMQ_LOCK_MS: 30000,
      BULLMQ_STALLED_INTERVAL_MS: 15000,
      BULLMQ_MAX_STALLED: 10,
      BLOCKED_RETRY_DELAY_MS: 5000,
      LEASE_RECHECK_DELAY_MS: 5000,
      SWEEP_INTERVAL_MS: 30000,
      SWEEP_LIMIT: 500,
    });
    expect(c.CRASH_AFTER_BATCHES).toBeUndefined();
    // Dispatch is BullMQ: no polling setting is left.
    expect(Object.keys(c).filter((k) => k.startsWith('POLL_'))).toEqual([]);
  });

  it('WORKER_DB_POOL_MAX defaults to concurrency + 1', () => {
    expect(loadWorkerConfig({ WORKER_CONCURRENCY: '7' }).WORKER_DB_POOL_MAX).toBe(8);
    expect(loadWorkerConfig({ WORKER_CONCURRENCY: '7', WORKER_DB_POOL_MAX: '3' }).WORKER_DB_POOL_MAX).toBe(3);
  });

  it('rejects BATCH_STATEMENT_TIMEOUT_MS >= lease', () => {
    expect(() => loadWorkerConfig({ LEASE_SECONDS: '5', BATCH_STATEMENT_TIMEOUT_MS: '5000' })).toThrow(
      /lease/i,
    );
  });

  it('rejects non-integer values', () => {
    expect(() => loadWorkerConfig({ BATCH_SIZE: '12abc' })).toThrow(/BATCH_SIZE/);
  });

  it('CRASH_AFTER_BATCHES is parsed when set', () => {
    expect(loadWorkerConfig({ CRASH_AFTER_BATCHES: '3' }).CRASH_AFTER_BATCHES).toBe(3);
  });

  it('validates the Redis and BullMQ settings', () => {
    expect(() => loadWorkerConfig({ REDIS_URL: 'localhost:6379' })).toThrow(/REDIS_URL/);
    expect(() => loadWorkerConfig({ BULL_PREFIX: 'a:b' })).toThrow(/BULL_PREFIX/);
    expect(() => loadWorkerConfig({ BULLMQ_LOCK_MS: '0' })).toThrow(/BULLMQ_LOCK_MS/);
    expect(() => loadWorkerConfig({ SWEEP_LIMIT: '1.5' })).toThrow(/SWEEP_LIMIT/);
    expect(loadWorkerConfig({ SWEEP_INTERVAL_MS: '250', BLOCKED_RETRY_DELAY_MS: '100' })).toMatchObject({
      SWEEP_INTERVAL_MS: 250,
      BLOCKED_RETRY_DELAY_MS: 100,
    });
  });
});
