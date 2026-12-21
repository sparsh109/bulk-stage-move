import { randomUUID } from 'node:crypto';
import type { Logger } from '@bulk/shared';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { pinoHttp } from 'pino-http';

const MAX_REQUEST_ID = 128;

/** Client-supplied X-Request-Id when present and sane, otherwise a new UUID. */
function requestId(req: IncomingMessage): string {
  const raw = req.headers['x-request-id'];
  const v = Array.isArray(raw) ? raw[0] : raw;
  return v && v.length > 0 && v.length <= MAX_REQUEST_ID ? v : randomUUID();
}

/** pino-http: one log line per request; 4xx at warn, 5xx at error, health checks at debug. */
export function requestLogger(logger: Logger) {
  return pinoHttp({
    logger,
    genReqId: (req: IncomingMessage, res: ServerResponse) => {
      const id = requestId(req);
      res.setHeader('X-Request-Id', id); // set first, so even error responses carry it
      return id;
    },
    customLogLevel: (req: IncomingMessage, res: ServerResponse, err?: Error) => {
      if (err || res.statusCode >= 500) return 'error';
      if (res.statusCode >= 400) return 'warn';
      if (req.url === '/healthz' || req.url === '/readyz') return 'debug';
      return 'info';
    },
    serializers: {
      req: (req: { id: string; method: string; url: string }) => ({
        id: req.id,
        method: req.method,
        url: req.url,
      }),
      res: (res: { statusCode: number }) => ({ statusCode: res.statusCode }),
    },
  });
}
