/** Proves: api config defaults, and fail-fast on values that would be interpolated into SET LOCAL. */
import { loadApiConfig } from '../../src/config/env';

describe('api config', () => {
  it('applies documented defaults', () => {
    expect(loadApiConfig({})).toMatchObject({
      PORT: 3000,
      API_DB_POOL_MAX: 20,
      MAX_BULK_SIZE: 50000,
      SNAPSHOT_COUNT_TIMEOUT_MS: 15000,
      SHUTDOWN_TIMEOUT_MS: 25000,
      REDIS_URL: 'redis://localhost:6379',
      BULL_PREFIX: 'bulk',
      DISPATCH_TIMEOUT_MS: 1000,
      LOG_LEVEL: 'info',
      LOG_PRETTY: false,
    });
  });

  it('parses integers strictly', () => {
    expect(loadApiConfig({ PORT: '3100', MAX_BULK_SIZE: '500000' })).toMatchObject({
      PORT: 3100,
      MAX_BULK_SIZE: 500000,
    });
    expect(() => loadApiConfig({ MAX_BULK_SIZE: '12abc' })).toThrow(/MAX_BULK_SIZE/);
    expect(() => loadApiConfig({ SNAPSHOT_COUNT_TIMEOUT_MS: '1.5' })).toThrow(/SNAPSHOT_COUNT_TIMEOUT_MS/);
    expect(() => loadApiConfig({ PORT: '0' })).toThrow(/PORT/);
  });

  it('validates the Redis settings used for dispatch', () => {
    expect(loadApiConfig({ REDIS_URL: 'rediss://cache:6380/1', BULL_PREFIX: 'bulk-a_1' })).toMatchObject({
      REDIS_URL: 'rediss://cache:6380/1',
      BULL_PREFIX: 'bulk-a_1',
    });
    expect(() => loadApiConfig({ REDIS_URL: 'http://cache:6379' })).toThrow(/REDIS_URL/);
    // ':' separates BullMQ key segments, so a prefix containing it could collide with another queue's keys.
    expect(() => loadApiConfig({ BULL_PREFIX: 'a:b' })).toThrow(/BULL_PREFIX/);
    expect(() => loadApiConfig({ DISPATCH_TIMEOUT_MS: '0' })).toThrow(/DISPATCH_TIMEOUT_MS/);
  });
});
