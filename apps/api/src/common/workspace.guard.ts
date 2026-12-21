import { CanActivate, ExecutionContext, HttpStatus, Inject, Injectable } from '@nestjs/common';
import { Pool } from 'pg';
import { PG_POOL } from '@app/db/pool';
import { ApiError } from './api-error';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export interface WorkspaceRequest {
  headers: Record<string, string | string[] | undefined>;
  workspaceId?: string;
}

/**
 * Every endpoint is tenant-scoped: resolve X-Workspace-Id before any handler runs.
 * No auth (documented assumption): the header is trusted once the workspace exists.
 */
@Injectable()
export class WorkspaceGuard implements CanActivate {
  constructor(@Inject(PG_POOL) private readonly pool: Pool) {}

  async canActivate(ctx: ExecutionContext): Promise<boolean> {
    const req = ctx.switchToHttp().getRequest<WorkspaceRequest>();
    const raw = req.headers['x-workspace-id'];
    const value = Array.isArray(raw) ? raw[0] : raw;
    if (!value || !UUID_RE.test(value)) {
      throw new ApiError(
        HttpStatus.BAD_REQUEST,
        'INVALID_WORKSPACE_HEADER',
        'X-Workspace-Id header is required and must be a UUID',
      );
    }
    const id = value.toLowerCase();
    // Primary-key lookup; cheap enough to run per request.
    const r = await this.pool.query('SELECT 1 FROM workspaces WHERE id = $1', [id]);
    if (r.rowCount === 0) {
      throw new ApiError(HttpStatus.NOT_FOUND, 'WORKSPACE_NOT_FOUND', 'Workspace not found');
    }
    req.workspaceId = id;
    return true;
  }
}
