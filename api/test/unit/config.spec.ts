/** Proves: api config defaults, and fail-fast on values that would be interpolated into SET LOCAL. */
import { loadApiConfig } from '../../src/config/env';

describe('api config', () => {
  it('applies documented defaults', () => {
    expect(loadApiConfig({})).toMatchObject({
      PORT: 3000,
      API_DB_POOL_MAX: 20,
      MAX_BULK_SIZE: 50000,
      SNAPSHOT_STATEMENT_TIMEOUT_MS: 15000,
      SHUTDOWN_TIMEOUT_MS: 25000,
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
    expect(() => loadApiConfig({ SNAPSHOT_STATEMENT_TIMEOUT_MS: '1.5' })).toThrow(
      /SNAPSHOT_STATEMENT_TIMEOUT_MS/,
    );
    expect(() => loadApiConfig({ PORT: '0' })).toThrow(/PORT/);
  });
});
