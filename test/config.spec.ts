/** Proves: config defaults, and the startup check that a batch statement can never outlive its lease. */
import { loadConfig } from '@app/domain/config';
import { isStage, STAGES } from '@app/domain/stages';

describe('config', () => {
  it('applies documented defaults', () => {
    const c = loadConfig({});
    expect(c).toMatchObject({
      PORT: 3000,
      API_DB_POOL_MAX: 20,
      MAX_BULK_SIZE: 50000,
      WORKER_CONCURRENCY: 4,
      WORKER_DB_POOL_MAX: 5,
      BATCH_SIZE: 500,
      LEASE_SECONDS: 30,
      MAX_ATTEMPTS: 5,
      BATCH_STATEMENT_TIMEOUT_MS: 10000,
    });
    expect(c.CRASH_AFTER_BATCHES).toBeUndefined();
  });

  it('WORKER_DB_POOL_MAX defaults to concurrency + 1', () => {
    expect(loadConfig({ WORKER_CONCURRENCY: '7' }).WORKER_DB_POOL_MAX).toBe(8);
  });

  it('rejects BATCH_STATEMENT_TIMEOUT_MS >= lease', () => {
    expect(() => loadConfig({ LEASE_SECONDS: '5', BATCH_STATEMENT_TIMEOUT_MS: '5000' })).toThrow(/lease/i);
  });

  it('rejects non-integer values', () => {
    expect(() => loadConfig({ BATCH_SIZE: '12abc' })).toThrow(/BATCH_SIZE/);
  });
});

describe('stages', () => {
  it('has 12 ordered stages and validates membership', () => {
    expect(STAGES).toHaveLength(12);
    expect(isStage('qualified')).toBe(true);
    expect(isStage('nope')).toBe(false);
    expect(isStage(3)).toBe(false);
  });
});
