/** Proves: error hierarchy codes/statuses and the abortable sleep used for interruptible idle waits. */
import {
  AppError,
  FilterTooBroadError,
  NotFoundError,
  ServiceUnavailableError,
  sleep,
  ValidationError,
} from '@bulk/shared';

describe('AppError hierarchy', () => {
  it('carries status, code and exposure', () => {
    const cases: [AppError, number, string][] = [
      [new ValidationError('bad'), 400, 'VALIDATION_ERROR'],
      [new ValidationError('bad', undefined, 'INVALID_JSON'), 400, 'INVALID_JSON'],
      [new NotFoundError('BULK_JOB_NOT_FOUND', 'nope'), 404, 'BULK_JOB_NOT_FOUND'],
      [new FilterTooBroadError(50000), 422, 'FILTER_TOO_BROAD'],
      [new ServiceUnavailableError('SERVICE_UNAVAILABLE', 'down'), 503, 'SERVICE_UNAVAILABLE'],
    ];
    for (const [e, status, code] of cases) {
      expect(e).toBeInstanceOf(AppError);
      expect(e).toMatchObject({ status, code, expose: true });
    }
    expect(new FilterTooBroadError(50000).message).toBe('Filter matches more than 50000 opportunities');
  });
});

describe('sleep', () => {
  it('waits', async () => {
    const t = Date.now();
    await sleep(30);
    expect(Date.now() - t).toBeGreaterThanOrEqual(25);
  });
  it('ends immediately on abort', async () => {
    const ac = new AbortController();
    const t = Date.now();
    const p = sleep(10_000, ac.signal);
    ac.abort();
    await p;
    expect(Date.now() - t).toBeLessThan(500);
  });
  it('returns at once if already aborted', async () => {
    const ac = new AbortController();
    ac.abort();
    const t = Date.now();
    await sleep(10_000, ac.signal);
    expect(Date.now() - t).toBeLessThan(100);
  });
});
