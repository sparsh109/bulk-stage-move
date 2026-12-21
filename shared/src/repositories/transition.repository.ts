import type { Queryable } from './db';

export class TransitionRepository {
  /** Audit row for a manual move; must run in the same transaction as the change it records. */
  async insertManual(
    db: Queryable,
    t: { workspaceId: string; opportunityId: string; fromStage: string; toStage: string },
  ): Promise<void> {
    await db.query(
      `INSERT INTO opportunity_transitions (workspace_id, opportunity_id, from_stage, to_stage, source)
       VALUES ($1, $2, $3, $4, 'manual')`,
      [t.workspaceId, t.opportunityId, t.fromStage, t.toStage],
    );
  }
}
