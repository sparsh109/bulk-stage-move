/**
 * Proves the HTTP shell around the handlers:
 *  - liveness/readiness need no workspace header;
 *  - every response carries X-Request-Id (echoed when sane, generated otherwise);
 *  - every failure has the single { error: { code, message } } shape and internals never leak.
 */
import { createLogger } from '@bulk/shared';
import { createPool } from '@bulk/shared/repositories';
import { closeTestPool, createWorkspace, resetDb, TEST_DATABASE_URL } from '@bulk/shared/fixtures';
import type { Express } from 'express';
import request from 'supertest';
import { createApi } from '../../src/bootstrap';
import { loadApiConfig } from '../../src/config/env';
import { buildTestApp } from '../helpers/app';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

let app: Express;
beforeAll(() => {
  app = buildTestApp();
});
afterAll(closeTestPool);
beforeEach(resetDb);

describe('health routes', () => {
  it('GET /healthz → 200 ok without a workspace header', async () => {
    const r = await request(app).get('/healthz');
    expect(r.status).toBe(200);
    expect(r.body).toEqual({ status: 'ok' });
  });

  it('GET /readyz → 200 ready without a workspace header', async () => {
    const r = await request(app).get('/readyz');
    expect(r.status).toBe(200);
    expect(r.body).toEqual({ status: 'ready' });
  });
});

describe('X-Request-Id', () => {
  it('echoes a client-supplied id of at most 128 chars', async () => {
    const r = await request(app).get('/healthz').set('X-Request-Id', 'abc-123');
    expect(r.headers['x-request-id']).toBe('abc-123');
  });

  it('generates a UUID when absent or longer than 128 chars, also on errors', async () => {
    expect((await request(app).get('/healthz')).headers['x-request-id']).toMatch(UUID);
    const long = await request(app).get('/healthz').set('X-Request-Id', 'x'.repeat(129));
    expect(long.headers['x-request-id']).toMatch(UUID);
    expect((await request(app).get('/opportunities')).headers['x-request-id']).toMatch(UUID);
  });
});

describe('error mapping', () => {
  it('unknown route → 404 ROUTE_NOT_FOUND', async () => {
    const r = await request(app).get('/nope');
    expect(r.status).toBe(404);
    expect(r.body).toEqual({ error: { code: 'ROUTE_NOT_FOUND', message: expect.any(String) } });
  });

  it('malformed JSON → 400 INVALID_JSON', async () => {
    const ws = await createWorkspace();
    const r = await request(app)
      .post('/opportunities')
      .set('X-Workspace-Id', ws)
      .set('Content-Type', 'application/json')
      .send('{"name": ');
    expect(r.status).toBe(400);
    expect(r.body.error.code).toBe('INVALID_JSON');
  });

  it('body over 100kb → 413 PAYLOAD_TOO_LARGE', async () => {
    const ws = await createWorkspace();
    const r = await request(app)
      .post('/opportunities')
      .set('X-Workspace-Id', ws)
      .send({ name: 'x'.repeat(120 * 1024) });
    expect(r.status).toBe(413);
    expect(r.body.error.code).toBe('PAYLOAD_TOO_LARGE');
  });

  it('validation errors summarise the zod issues as `path: message` and include details', async () => {
    const ws = await createWorkspace();
    const r = await request(app).post('/opportunities').set('X-Workspace-Id', ws).send({ name: '' });
    expect(r.status).toBe(400);
    expect(r.body.error.code).toBe('VALIDATION_ERROR');
    expect(r.body.error.message).toMatch(/name: /);
    expect(r.body.error.message).toMatch(/ownerId: /);
    expect(Array.isArray(r.body.error.details)).toBe(true);
  });

  it('unexpected error → 500 INTERNAL_ERROR with a generic message (no SQL, no stack)', async () => {
    const config = loadApiConfig(process.env);
    const pool = createPool({ connectionString: TEST_DATABASE_URL, max: 1, applicationName: 'http-spec' });
    await pool.end(); // every query now throws "Cannot use a pool after calling end on the pool"
    const broken = createApi({
      config,
      logger: createLogger({ service: 'api', level: 'silent' }),
      pool,
      dispatcher: { dispatch: async () => 'created' }, // never reached: no bulk submit in this test
    }).app;
    const r = await request(broken)
      .get('/opportunities?stage=qualified')
      .set('X-Workspace-Id', '9b2f8a52-6c1e-4b8e-9f3a-2d7c1e5b4a90');
    expect(r.status).toBe(500);
    expect(r.body).toEqual({ error: { code: 'INTERNAL_ERROR', message: 'Internal server error' } });
  });
});
