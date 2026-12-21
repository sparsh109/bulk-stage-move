import type { Queryable } from './db';

export class WorkspaceRepository {
  /** Primary-key lookup; cheap enough to run per request. */
  async exists(db: Queryable, id: string): Promise<boolean> {
    const r = await db.query('SELECT 1 FROM workspaces WHERE id = $1', [id]);
    return (r.rowCount ?? 0) > 0;
  }
}
