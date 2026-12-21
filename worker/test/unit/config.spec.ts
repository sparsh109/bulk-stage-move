/** Proves: worker config defaults, and the startup check that a batch statement can never outlive its lease. */
import { loadWorkerConfig } from '../../src/config/env';

describe('worker config', () => {
  it('applies documented defaults', () => {
    const c = loadWorkerConfig({});
    expect(c).toMatchObject({
      WORKER_CONCURRENCY: 4,
      WORKER_DB_POOL_MAX: 5,
      POLL_INTERVAL_MS: 1000,
      BATCH_SIZE: 500,
      BATCH_PAUSE_MS: 50,
      LEASE_SECONDS: 30,
      MAX_ATTEMPTS: 5,
      BATCH_LOCK_TIMEOUT_MS: 2000,
      BATCH_STATEMENT_TIMEOUT_MS: 10000,
      BATCH_MAX_TRANSIENT_RETRIES: 10,
      SHUTDOWN_TIMEOUT_MS: 25000,
    });
    expect(c.CRASH_AFTER_BATCHES).toBeUndefined();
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
});
