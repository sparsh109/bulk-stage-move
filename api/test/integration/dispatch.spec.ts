/**
 * Proves the API side of BullMQ dispatch (spec §2.3):
 *  - after the submit transaction COMMITS, exactly one message (jobId = bulk job id) is dispatched;
 *  - an identical resubmit returns the same job and still leaves one message, and it re-dispatches a message
 *    that was lost (heals a failed dispatch without waiting for the sweep);
 *  - dispatch failure (Redis down) is logged and never fails the request: 202 and the job row exists;
 *  - a job born completed (nothing matched) and a rejected submit (422) dispatch nothing.
 */
import type { Logger } from '@bulk/shared';
import { BulkJobDispatcher, createBulkQueue, createRedisConnection } from '@bulk/shared/messaging';
import {
  closeTestPool,
  createWorkspace,
  insertOpportunities,
  jobRow,
  resetDb,
  TEST_BULL_PREFIX,
  testPool,
  testQueue,
} from '@bulk/shared/fixtures';
import type { Express } from 'express';
import pino from 'pino';
import request from 'supertest';
import { buildTestApp } from '../helpers/app';

beforeEach(resetDb);
afterAll(closeTestPool);

const BODY = { filter: { stage: 'qualified' }, targetStage: 'proposal_sent' };
const submit = (app: Express, ws: string, body: object = BODY) =>
  request(app).post('/bulk-jobs').set('X-Workspace-Id', ws).send(body);

async function workspaceWith(n: number) {
  const ws = await createWorkspace();
  if (n > 0) await insertOpportunities(ws, n, { stage: 'qualified' });
  return ws;
}

function captureLogger(): { logger: Logger; lines: Record<string, unknown>[] } {
  const lines: Record<string, unknown>[] = [];
  const logger = pino({ level: 'debug' }, { write: (s: string) => void lines.push(JSON.parse(s)) });
  return { logger, lines };
}

it('submit dispatches exactly one message for the new job, with the versioned payload', async () => {
  const ws = await workspaceWith(5);
  const r = await submit(buildTestApp(), ws);
  expect(r.status).toBe(202);

  expect(await testQueue().count()).toBe(1);
  const msg = await testQueue().getJob(r.body.jobId);
  expect(msg?.name).toBe('bulk-move');
  expect(msg?.data).toEqual({ v: 1, bulkJobId: r.body.jobId, workspaceId: ws });
});

it('the job row is committed before the message is dispatched', async () => {
  const ws = await workspaceWith(5);
  const seen: Array<string | undefined> = [];
  // A dispatcher that looks at the database on ANOTHER connection when it is called: only committed rows exist.
  const probe = {
    dispatch: async (id: string) => {
      const r = await testPool().query(`SELECT status FROM bulk_jobs WHERE id = $1`, [id]);
      seen.push(r.rows[0]?.status);
      return 'created' as const;
    },
  };
  const r = await submit(buildTestApp({}, { dispatcher: probe }), ws);
  expect(r.status).toBe(202);
  expect(seen).toEqual(['queued']);
});

it('an identical resubmit returns the same job and leaves one message; a lost message is re-dispatched', async () => {
  const ws = await workspaceWith(5);
  const app = buildTestApp();
  const first = await submit(app, ws);
  const again = await submit(app, ws);
  expect(again.status).toBe(202);
  expect(again.headers['idempotent-replayed']).toBe('true');
  expect(again.body.jobId).toBe(first.body.jobId);
  expect(await testQueue().count()).toBe(1);

  // The message disappears (e.g. Redis lost it). The replay path dispatches again: healed at once.
  await (await testQueue().getJob(first.body.jobId))!.remove();
  expect(await testQueue().count()).toBe(0);
  expect((await submit(app, ws)).body.jobId).toBe(first.body.jobId);
  expect(await testQueue().getJob(first.body.jobId)).toBeDefined();
  expect(await testQueue().count()).toBe(1);
});

it('Redis down: still 202, the job row exists, and the failure is logged as a warning with the job id', async () => {
  const ws = await workspaceWith(5);
  const connection = createRedisConnection('redis://localhost:1/0', 'producer');
  const queue = createBulkQueue(connection, TEST_BULL_PREFIX);
  queue.on('error', () => undefined); // expected connection errors
  const { logger, lines } = captureLogger();
  try {
    const app = buildTestApp({}, { dispatcher: new BulkJobDispatcher(queue, 300), logger });
    const started = Date.now();
    const r = await submit(app, ws);
    expect(r.status).toBe(202);
    expect(Date.now() - started).toBeLessThan(2000); // bounded by DISPATCH_TIMEOUT_MS, not a hang
    expect(await jobRow(r.body.jobId)).toMatchObject({ status: 'queued' });
    const warn = lines.find((l) => l.msg === 'dispatch failed; the sweep will dispatch this job');
    expect(warn).toMatchObject({ level: 40, jobId: r.body.jobId, workspaceId: ws });
  } finally {
    await queue.close().catch(() => undefined);
    connection.disconnect();
  }
});

it('a job born completed (nothing matched) is not dispatched', async () => {
  const ws = await workspaceWith(0);
  const r = await submit(buildTestApp(), ws);
  expect(r.status).toBe(202);
  expect(r.body.status).toBe('completed');
  expect(await testQueue().count()).toBe(0);
});

it('a rejected submit (filter too broad) dispatches nothing', async () => {
  const ws = await workspaceWith(5);
  const r = await submit(buildTestApp({ MAX_BULK_SIZE: 3 }), ws);
  expect(r.status).toBe(422);
  expect(await testQueue().count()).toBe(0);
});
