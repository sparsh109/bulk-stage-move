/**
 * Proves: which errors the worker retries in place. lock_timeout (55P03) etc. are TRANSIENT, so a batch
 * blocked by an interactive writer backs off and retries instead of giving up the job.
 */
import { isTransient } from '@bulk/shared';

describe('isTransient', () => {
  it.each(['55P03', '57014', '40P01', '40001', '57P01', '08006', '08003'])('%s is transient', (code) => {
    expect(isTransient(Object.assign(new Error('x'), { code }))).toBe(true);
  });
  it('connection-level node errors are transient', () => {
    expect(isTransient(Object.assign(new Error('x'), { code: 'ECONNRESET' }))).toBe(true);
    expect(isTransient(new Error('Connection terminated unexpectedly'))).toBe(true);
  });
  it.each(['23505', '23514', '22P02', undefined])('%s is not transient', (code) => {
    expect(isTransient(Object.assign(new Error('x'), { code }))).toBe(false);
  });
});
