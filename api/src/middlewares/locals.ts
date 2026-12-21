import type { Response } from 'express';

/**
 * Typed access to what the middlewares put on res.locals. Handlers only run after the workspace and
 * validate middlewares, so both values are always present there.
 */
export const workspaceOf = (res: Response): string => res.locals.workspaceId as string;
export const inputOf = <T>(res: Response): T => res.locals.input as T;
