import { NotFoundError } from '@bulk/shared';
import type { Request } from 'express';

export function notFoundMiddleware(req: Request): never {
  throw new NotFoundError('ROUTE_NOT_FOUND', `Route ${req.method} ${req.path} not found`);
}
