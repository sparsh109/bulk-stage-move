/**
 * The pickup latency in BENCHMARKS.md (submit → first committed step, submit → first moved batch) is read from
 * the worker's pino log, because the client polls every 500 ms and cannot see when the first chunk committed.
 * Without these checks a wrong job's lines, or a non-JSON line, would silently produce a wrong number.
 */
import { pickupFromLog } from '../bench/bulk-run';

const JOB = 'job-a';
const line = (time: string, msg: string, jobId = JOB) => JSON.stringify({ level: 30, time, jobId, msg });

it('measures submit → first committed step and submit → first moved batch for its own job only', () => {
  const log = [
    line('2026-12-23T10:00:00.050Z', 'snapshot chunk committed', 'other-job'),
    'not json: npm banner',
    line('2026-12-23T10:00:00.090Z', 'claimed job'),
    line('2026-12-23T10:00:00.150Z', 'snapshot chunk committed'),
    line('2026-12-23T10:00:00.250Z', 'snapshot chunk committed'),
    line('2026-12-23T10:00:00.400Z', 'batch committed', 'other-job'),
    line('2026-12-23T10:00:00.700Z', 'batch committed'),
    line('2026-12-23T10:00:00.800Z', 'batch committed'),
  ].join('\n');

  expect(pickupFromLog(log, JOB, '2026-12-23T10:00:00.000Z')).toEqual({
    claimedMs: 90,
    firstStepMs: 150,
    firstMoveBatchMs: 700,
  });
});

it('a job without a snapshot chunk (already snapshotted) starts with a move batch', () => {
  const log = [line('2026-12-23T10:00:01.000Z', 'batch committed')].join('\n');
  expect(pickupFromLog(log, JOB, '2026-12-23T10:00:00.000Z')).toEqual({
    claimedMs: null,
    firstStepMs: 1000,
    firstMoveBatchMs: 1000,
  });
});

it('returns nulls when the log has no line for the job', () => {
  expect(
    pickupFromLog(line('2026-12-23T10:00:01.000Z', 'batch committed', 'x'), JOB, '2026-12-23T10:00:00Z'),
  ).toEqual({ claimedMs: null, firstStepMs: null, firstMoveBatchMs: null });
});
