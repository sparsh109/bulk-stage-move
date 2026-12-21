import type { NextFunction, Request, Response } from 'express';

/** What the middleware needs from ApiLifecycle. */
export interface ShutdownState {
  isShuttingDown(): boolean;
  /** Counts the request as in flight until its response finishes or its connection closes. */
  track(res: Response): void;
}

/** The one logger method the gate uses (it runs before the request logger, so it logs its own 503s). */
export interface ShutdownLog {
  warn(obj: Record<string, unknown>, msg: string): void;
}

const RETRY_AFTER_SECONDS = '5';

/**
 * FIRST in the chain: once shutdown has started every new request gets a cheap 503 (no body parsing, no DB),
 * with Retry-After and Connection: close so the client retries elsewhere. Each rejection is logged at warn
 * here because the request logger further down the chain never sees it.
 */
export function shutdownMiddleware(state: ShutdownState, log: ShutdownLog) {
  return (req: Request, res: Response, next: NextFunction): void => {
    if (state.isShuttingDown()) {
      const requestId = req.headers['x-request-id'];
      log.warn(
        {
          method: req.method,
          url: req.originalUrl,
          requestId: typeof requestId === 'string' ? requestId : undefined,
          statusCode: 503,
        },
        'request rejected: shutting down',
      );
      res.setHeader('Retry-After', RETRY_AFTER_SECONDS);
      res.setHeader('Connection', 'close');
      res.status(503).json({ error: { code: 'SERVICE_UNAVAILABLE', message: 'Server is shutting down' } });
      return;
    }
    state.track(res);
    next();
  };
}
