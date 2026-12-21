import { AppError, Logger } from '@bulk/shared';
import type { NextFunction, Request, Response } from 'express';

interface BodyParserError {
  type?: string;
}

const body = (code: string, message: string, details?: unknown) => ({
  error: details === undefined ? { code, message } : { code, message, details },
});

/**
 * Single error shape for every failure: { error: { code, message, details? } }.
 * Unknown errors are logged in full but answered with a generic 500: never a stack, SQL or raw message.
 */
export function errorMiddleware(logger: Logger) {
  // Express recognises an error handler by its 4 parameters.
  return (err: unknown, req: Request, res: Response, next: NextFunction): void => {
    if (res.headersSent) return next(err);
    const log = (req as Request & { log?: Logger }).log ?? logger;

    if (err instanceof AppError) {
      if (err.status >= 500) log.error({ err }, err.message);
      else log.warn({ code: err.code }, err.message);
      res.status(err.status).json(body(err.code, err.message, err.details));
      return;
    }
    const type = (err as BodyParserError | null)?.type;
    if (type === 'entity.parse.failed') {
      res.status(400).json(body('INVALID_JSON', 'Request body is not valid JSON'));
      return;
    }
    if (type === 'entity.too.large') {
      res.status(413).json(body('PAYLOAD_TOO_LARGE', 'Request body is too large'));
      return;
    }
    log.error({ err }, 'unhandled error');
    res.status(500).json(body('INTERNAL_ERROR', 'Internal server error'));
  };
}
