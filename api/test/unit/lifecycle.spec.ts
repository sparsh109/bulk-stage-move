/**
 * Proves the ApiLifecycle decisions without a real server:
 *  - shutdown is idempotent (a second signal does not start a second drain);
 *  - a drain that never finishes is cut at SHUTDOWN_TIMEOUT_MS: closeAllConnections() + exit code 1;
 *  - a clean drain ends the pool and requests exit 0; a fatal trigger requests exit 1.
 */
import { createLogger } from '@bulk/shared';
import type { NextFunction, Request, Response } from 'express';
import { EventEmitter } from 'node:events';
import { ApiLifecycle, ServerLike } from '../../src/lifecycle';
import { shutdownMiddleware } from '../../src/middlewares/shutdown.middleware';

const logger = createLogger({ service: 'api', level: 'silent' });

function fakeServer(): ServerLike & { calls: string[] } {
  const calls: string[] = [];
  return {
    calls,
    close: () => {
      calls.push('close');
    },
    closeIdleConnections: () => calls.push('closeIdle'),
    closeAllConnections: () => calls.push('closeAll'),
  };
}

function setup(timeoutMs = 50) {
  const server = fakeServer();
  const pool = { end: jest.fn().mockResolvedValue(undefined) };
  const exit = jest.fn();
  const lifecycle = new ApiLifecycle({ logger, pool, config: { SHUTDOWN_TIMEOUT_MS: timeoutMs }, exit });
  lifecycle.attach(server);
  return { server, pool, exit, lifecycle };
}

/** Sends a request through the gate that never finishes (its response never emits finish/close). */
function hangingRequest(lifecycle: ApiLifecycle): EventEmitter {
  const res = Object.assign(new EventEmitter(), { setHeader: jest.fn(), status: jest.fn(), json: jest.fn() });
  const next: NextFunction = jest.fn();
  shutdownMiddleware(lifecycle, logger)({ headers: {} } as Request, res as unknown as Response, next);
  expect(next).toHaveBeenCalled();
  return res;
}

describe('ApiLifecycle', () => {
  it('clean drain: close → closeIdle, pool ended, exit 0', async () => {
    const { server, pool, exit, lifecycle } = setup();
    expect(lifecycle.isReady()).toBe(true);
    await lifecycle.shutdown({ reason: 'SIGTERM' });
    expect(lifecycle.isReady()).toBe(false);
    expect(server.calls.slice(0, 2)).toEqual(['close', 'closeIdle']);
    expect(server.calls).not.toContain('closeAll');
    expect(pool.end).toHaveBeenCalledTimes(1);
    expect(exit).toHaveBeenCalledWith(0);
  });

  it('waits for in-flight requests, then exits 0', async () => {
    const { pool, exit, lifecycle } = setup(5000);
    const res = hangingRequest(lifecycle);
    const done = lifecycle.shutdown({ reason: 'SIGTERM' });
    await new Promise((r) => setTimeout(r, 30));
    expect(pool.end).not.toHaveBeenCalled(); // still draining
    res.emit('finish');
    await done;
    expect(pool.end).toHaveBeenCalled();
    expect(exit).toHaveBeenCalledWith(0);
  });

  it('timeout: a drain that never finishes → closeAllConnections and exit code 1', async () => {
    const { server, pool, exit, lifecycle } = setup(50);
    hangingRequest(lifecycle);
    await lifecycle.shutdown({ reason: 'SIGTERM' });
    expect(server.calls).toContain('closeAll');
    expect(pool.end).toHaveBeenCalled();
    expect(exit).toHaveBeenCalledWith(1);
  });

  it('is idempotent: a repeated signal reuses the same shutdown', async () => {
    const { pool, exit, lifecycle } = setup();
    const a = lifecycle.shutdown({ reason: 'SIGTERM' });
    const b = lifecycle.shutdown({ reason: 'SIGINT' });
    await Promise.all([a, b]);
    expect(pool.end).toHaveBeenCalledTimes(1);
    expect(exit).toHaveBeenCalledTimes(1);
  });

  it('fatal trigger → exit 1 even when the drain is clean', async () => {
    const { exit, lifecycle } = setup();
    await lifecycle.shutdown({ reason: 'uncaughtException', fatal: true });
    expect(exit).toHaveBeenCalledWith(1);
  });

  it('closes the queue connection after the HTTP drain and before the pool', async () => {
    const order: string[] = [];
    const server = fakeServer();
    const lifecycle = new ApiLifecycle({
      logger,
      pool: { end: async () => void order.push('pool.end') },
      config: { SHUTDOWN_TIMEOUT_MS: 50 },
      exit: (code) => void order.push(`exit ${code}`),
      closeQueue: async () => void order.push('queue.close'),
    });
    lifecycle.attach(server);
    const res = hangingRequest(lifecycle);
    const done = lifecycle.shutdown({ reason: 'SIGTERM' });
    await new Promise((r) => setTimeout(r, 10));
    expect(order).toEqual([]); // a request is still in flight: nothing is closed yet
    res.emit('finish');
    await done;
    expect(order).toEqual(['queue.close', 'pool.end', 'exit 0']);
  });

  it('a failing queue close is logged and does not change the exit code', async () => {
    const pool = { end: jest.fn().mockResolvedValue(undefined) };
    const exit = jest.fn();
    const lifecycle = new ApiLifecycle({
      logger,
      pool,
      config: { SHUTDOWN_TIMEOUT_MS: 50 },
      exit,
      closeQueue: () => Promise.reject(new Error('redis gone')),
    });
    lifecycle.attach(fakeServer());
    await lifecycle.shutdown({ reason: 'SIGTERM' });
    expect(pool.end).toHaveBeenCalledTimes(1);
    expect(exit).toHaveBeenCalledWith(0);
  });

  it('shutdown middleware: once shutting down, new requests get 503 SERVICE_UNAVAILABLE with Retry-After and Connection: close', async () => {
    const { lifecycle } = setup(5000);
    const inFlight = hangingRequest(lifecycle); // keeps the drain open while we probe the gate
    const done = lifecycle.shutdown({ reason: 'SIGTERM' });
    const headers: Record<string, string> = {};
    const res = {
      setHeader: (k: string, v: string) => (headers[k.toLowerCase()] = v),
      status: jest.fn().mockReturnThis(),
      json: jest.fn(),
    };
    const next = jest.fn();
    shutdownMiddleware(lifecycle, logger)({ headers: {} } as Request, res as unknown as Response, next);
    expect(next).not.toHaveBeenCalled();
    expect(res.status).toHaveBeenCalledWith(503);
    expect(res.json).toHaveBeenCalledWith({
      error: { code: 'SERVICE_UNAVAILABLE', message: 'Server is shutting down' },
    });
    expect(headers).toMatchObject({ 'retry-after': '5', connection: 'close' });
    // Finish the drain so its 5 s timer does not outlive the test (it kept Jest alive after the run).
    inFlight.emit('finish');
    await done;
  });

  it('shutdown middleware: every 503 it sends is logged (the gate runs before the request logger)', async () => {
    const { lifecycle } = setup(5000);
    const inFlight = hangingRequest(lifecycle);
    const done = lifecycle.shutdown({ reason: 'SIGTERM' });
    const log = { warn: jest.fn() };
    const res = { setHeader: jest.fn(), status: jest.fn().mockReturnThis(), json: jest.fn() };
    const req = { method: 'GET', originalUrl: '/readyz', headers: { 'x-request-id': 'abc' } };
    shutdownMiddleware(lifecycle, log)(req as unknown as Request, res as unknown as Response, jest.fn());
    expect(log.warn).toHaveBeenCalledWith(
      { method: 'GET', url: '/readyz', requestId: 'abc', statusCode: 503 },
      'request rejected: shutting down',
    );
    inFlight.emit('finish');
    await done;
  });
});
