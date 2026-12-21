/**
 * Proves: every health state is derived from DB state + DB time, so the progress endpoint can tell
 * "waiting for another job of this workspace" from "waiting for a free worker", and "running" from
 * "worker died, lease expired" — without trusting any application server clock.
 */
import { deriveHealth, itemsPerSecond } from '../../src/domains/bulk-job.health';

const now = new Date('2026-01-01T00:00:10Z');
const future = new Date('2026-01-01T00:00:20Z');
const past = new Date('2026-01-01T00:00:05Z');

describe('deriveHealth', () => {
  it.each([
    ['completed', { status: 'completed', lockedUntil: null }, null],
    ['failed', { status: 'failed', lockedUntil: null }, null],
    ['waiting', { status: 'queued', lockedUntil: null }, 'some-job'],
    ['queued', { status: 'queued', lockedUntil: null }, null],
    ['running', { status: 'processing', lockedUntil: future }, null],
    ['running', { status: 'processing', lockedUntil: now }, null], // boundary: locked_until >= now
    ['stalled', { status: 'processing', lockedUntil: past }, null],
    ['stalled', { status: 'processing', lockedUntil: null }, null],
  ] as const)('%s ← %j blockedBy=%s', (expected, job, blockedBy) => {
    expect(deriveHealth(job, now, blockedBy)).toBe(expected);
  });
});

describe('itemsPerSecond', () => {
  it('is null before start or with no elapsed time, else rounded to 0.1', () => {
    expect(itemsPerSecond(10, null, now)).toBeNull();
    expect(itemsPerSecond(10, now, now)).toBeNull();
    expect(itemsPerSecond(100, new Date('2026-01-01T00:00:07Z'), now)).toBe(33.3);
  });
});
