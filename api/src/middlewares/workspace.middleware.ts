import { isUuid, NotFoundError, ValidationError } from '@bulk/shared';
import type { Queryable, WorkspaceRepository } from '@bulk/shared/repositories';
import type { NextFunction, Request, Response } from 'express';

/**
 * Every tenant-scoped route resolves X-Workspace-Id before any handler runs.
 * No auth (documented assumption): the header is trusted once the workspace exists.
 */
export function workspaceMiddleware(workspaces: WorkspaceRepository, db: Queryable) {
  return async (req: Request, res: Response, next: NextFunction): Promise<void> => {
    const value = req.header('x-workspace-id');
    if (!isUuid(value)) {
      throw new ValidationError(
        'X-Workspace-Id header is required and must be a UUID',
        undefined,
        'INVALID_WORKSPACE_HEADER',
      );
    }
    const id = value.toLowerCase();
    if (!(await workspaces.exists(db, id)))
      throw new NotFoundError('WORKSPACE_NOT_FOUND', 'Workspace not found');
    res.locals.workspaceId = id;
    next();
  };
}
