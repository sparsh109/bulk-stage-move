import type { NextFunction, Request, Response } from 'express';

/** What the middleware needs from ApiLifecycle. */
export interface ShutdownState {
  isShuttingDown(): boolean;
  /** Counts the request as in flight until its response finishes or its connection closes. */
  track(res: Response): void;
}

const RETRY_AFTER_SECONDS = '5';

/**
 * FIRST in the chain: once shutdown has started every new request gets a cheap 503 (no logging, no body
 * parsing, no DB), with Retry-After and Connection: close so the client retries elsewhere.
 */
export function shutdownMiddleware(state: ShutdownState) {
  return (_req: Request, res: Response, next: NextFunction): void => {
    if (state.isShuttingDown()) {
      res.setHeader('Retry-After', RETRY_AFTER_SECONDS);
      res.setHeader('Connection', 'close');
      res.status(503).json({ error: { code: 'SERVICE_UNAVAILABLE', message: 'Server is shutting down' } });
      return;
    }
    state.track(res);
    next();
  };
}
