/**
 * Proves: every health state is derived from DB state + DB time, so the progress endpoint can tell
 * "waiting for another job of this workspace" from "waiting for a free worker", and "running" from
 * "worker died, lease expired" — without trusting any application server clock.
 */
import { deriveHealth } from '@app/domain/job-health';

const now = new Date('2026-01-01T00:00:10Z');
const future = new Date('2026-01-01T00:00:20Z');
const past = new Date('2026-01-01T00:00:05Z');

describe('deriveHealth', () => {
  it.each([
    ['completed', { status: 'completed', lockedUntil: null, blockedBy: null }],
    ['failed', { status: 'failed', lockedUntil: null, blockedBy: null }],
    ['waiting', { status: 'queued', lockedUntil: null, blockedBy: 'some-job' }],
    ['queued', { status: 'queued', lockedUntil: null, blockedBy: null }],
    ['running', { status: 'processing', lockedUntil: future, blockedBy: null }],
    ['running', { status: 'processing', lockedUntil: now, blockedBy: null }], // boundary: locked_until >= now
    ['stalled', { status: 'processing', lockedUntil: past, blockedBy: null }],
    ['stalled', { status: 'processing', lockedUntil: null, blockedBy: null }],
  ])('%s ← %j', (expected, input) => {
    expect(deriveHealth({ ...input, dbNow: now })).toBe(expected);
  });
});
