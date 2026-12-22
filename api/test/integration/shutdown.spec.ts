/**
 * Proves graceful shutdown on a REAL server (ephemeral port):
 *  - an in-flight request (a manual move waiting on a row lock held by another connection) keeps running
 *    and completes with 200 after shutdown started;
 *  - meanwhile /readyz → 503 and a request arriving on an already-open connection → 503 SERVICE_UNAVAILABLE
 *    with Retry-After; brand-new TCP connections are refused (the listener is closed);
 *  - shutdown resolves only after the drain, ends the pool and requests exit 0.
 */
import { createLogger } from '@bulk/shared';
import {
  createWorkspace,
  insertOpportunities,
  resetDb,
  TEST_DATABASE_URL,
  testPool,
  closeTestPool,
} from '@bulk/shared/fixtures';
import { createPool } from '@bulk/shared/repositories';
import * as http from 'node:http';
import * as net from 'node:net';
import type { AddressInfo } from 'node:net';
import { createApi } from '../../src/bootstrap';
import { loadApiConfig } from '../../src/config/env';

beforeEach(resetDb);
afterAll(closeTestPool);

function send(port: number, method: string, path: string, ws: string, body?: object) {
  return new Promise<{ status: number; body: string }>((resolve, reject) => {
    const data = body ? JSON.stringify(body) : undefined;
    const req = http.request(
      {
        port,
        method,
        path,
        agent: false,
        headers: { 'X-Workspace-Id': ws, ...(data ? { 'Content-Type': 'application/json' } : {}) },
      },
      (res) => {
        let b = '';
        res.on('data', (c) => (b += c));
        res.on('end', () => resolve({ status: res.statusCode ?? 0, body: b }));
      },
    );
    req.on('error', reject);
    if (data) req.write(data);
    req.end();
  });
}

/**
 * Opens a raw connection and sends a request WITHOUT its final blank line: the connection is busy (not idle),
 * so closing idle connections does not drop it. finish() completes the request and returns the raw response.
 */
async function openPartialRequest(port: number, path: string, ws: string) {
  const socket = net.connect(port);
  await new Promise<void>((r) => socket.once('connect', () => r()));
  socket.write(`GET ${path} HTTP/1.1\r\nHost: localhost\r\nX-Workspace-Id: ${ws}\r\n`);
  let raw = '';
  socket.on('data', (c) => (raw += c));
  const ended = new Promise<void>((r) => socket.once('close', () => r()));
  return {
    finish: async () => {
      socket.write('\r\n');
      await ended; // Connection: close → the server ends the socket after the 503
      return raw;
    },
  };
}

it('drains in-flight requests, answers 503 meanwhile, then ends the pool and exits 0', async () => {
  const ws = await createWorkspace();
  const [oppId] = await insertOpportunities(ws, 1, { stage: 'qualified' });

  const config = { ...loadApiConfig(process.env), SHUTDOWN_TIMEOUT_MS: 10_000 };
  const pool = createPool({ connectionString: TEST_DATABASE_URL, max: 5, applicationName: 'shutdown-spec' });
  const exit = jest.fn();
  const { app, lifecycle } = createApi({
    config,
    logger: createLogger({ service: 'api', level: 'silent' }),
    pool,
    dispatcher: { dispatch: async () => 'created' }, // no bulk submit in this test
    exit,
  });
  const server = app.listen(0);
  await new Promise<void>((r) => server.once('listening', () => r()));
  lifecycle.attach(server);
  const port = (server.address() as AddressInfo).port;

  // 1. Hold a row lock from a separate connection so the PATCH below is guaranteed to be slow.
  const holder = await testPool().connect();
  await holder.query('BEGIN');
  await holder.query('SELECT 1 FROM opportunities WHERE id = $1 FOR UPDATE', [oppId]);
  const inFlight = send(port, 'PATCH', `/opportunities/${oppId}/stage`, ws, { toStage: 'negotiation' });
  const readyProbe = await openPartialRequest(port, '/readyz', ws);
  const apiProbe = await openPartialRequest(port, '/opportunities?stage=qualified', ws);
  await new Promise((r) => setTimeout(r, 200)); // the PATCH is now waiting on the row lock

  // 2. Shutdown starts while the PATCH is in flight.
  const shutdown = lifecycle.shutdown({ reason: 'SIGTERM' });
  expect(lifecycle.isReady()).toBe(false);

  // 3. Requests arriving on already-open connections are refused with 503; new connections are refused.
  const ready = await readyProbe.finish();
  expect(ready).toMatch(/^HTTP\/1\.1 503/);
  expect(ready).toMatch(/Retry-After: 5/i);
  const api = await apiProbe.finish();
  expect(api).toMatch(/^HTTP\/1\.1 503/);
  expect(api).toMatch(/"code":"SERVICE_UNAVAILABLE"/);
  await expect(send(port, 'GET', '/healthz', ws)).rejects.toMatchObject({ code: 'ECONNREFUSED' });

  // 4. The in-flight request is not cut: releasing the lock lets it complete normally.
  let shutdownDone = false;
  void shutdown.then(() => (shutdownDone = true));
  await new Promise((r) => setTimeout(r, 100));
  expect(shutdownDone).toBe(false); // still draining
  await holder.query('ROLLBACK');
  holder.release();
  const patched = await inFlight;
  expect(patched.status).toBe(200);
  expect(JSON.parse(patched.body)).toMatchObject({ stage: 'negotiation', version: 2 });

  // 5. Drained → pool ended → exit 0.
  await shutdown;
  expect(exit).toHaveBeenCalledWith(0);
  expect(pool.ended).toBe(true);
});
