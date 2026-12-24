import type { CanonicalFilter, SnapshotCandidate } from '../domains/bulk-job.types';
import type { NewOpportunity, OpportunityRow } from '../domains/opportunity.types';
import { buildFilterSql } from './filter-sql';
import type { Queryable } from './db';

/**
 * All SQL on `opportunities`. The VERSION RULE lives here and only here:
 *  - manualMove   is unconditional and bumps version (manual always wins);
 *  - guardedBulkMove only moves rows whose version still equals the snapshot's (bulk never overwrites
 *    a change made after its snapshot).
 */
export class OpportunityRepository {
  async insert(db: Queryable, o: NewOpportunity): Promise<OpportunityRow> {
    // No transition row on create: a transition records a stage *change*.
    const r = await db.query<OpportunityRow>(
      `INSERT INTO opportunities (workspace_id, name, value, status, owner_id, stage)
       VALUES ($1, $2, $3::numeric, $4, $5, $6)
       RETURNING *`,
      [o.workspaceId, o.name, o.value, o.status, o.ownerId, o.stage],
    );
    return r.rows[0];
  }

  /**
   * Lock the row for a manual move: serialises with any bulk batch touching it (we wait at most one batch
   * commit), and makes the returned stage exactly the stage being replaced.
   */
  async lockForUpdate(db: Queryable, workspaceId: string, id: string): Promise<OpportunityRow | null> {
    const r = await db.query<OpportunityRow>(
      `SELECT * FROM opportunities WHERE id = $1 AND workspace_id = $2 FOR UPDATE`,
      [id, workspaceId],
    );
    return r.rows[0] ?? null;
  }

  /** Manual move: unconditional; bumping version makes any in-flight bulk job skip this record. */
  async manualMove(db: Queryable, workspaceId: string, id: string, toStage: string): Promise<OpportunityRow> {
    const r = await db.query<OpportunityRow>(
      `UPDATE opportunities SET stage = $3, version = version + 1, updated_at = now()
       WHERE id = $1 AND workspace_id = $2
       RETURNING *`,
      [id, workspaceId, toStage],
    );
    return r.rows[0];
  }

  /**
   * Keyset pagination on ix_opp_ws_stage (workspace_id, stage, id): no OFFSET scan, stable under
   * concurrent inserts. Returns up to limit+1 rows so the caller knows whether another page exists.
   */
  async listByStage(
    db: Queryable,
    workspaceId: string,
    stage: string,
    limit: number,
    cursor: string | null,
  ): Promise<OpportunityRow[]> {
    const r = await db.query<OpportunityRow>(
      `SELECT * FROM opportunities
       WHERE workspace_id = $1 AND stage = $2 AND ($3::uuid IS NULL OR id > $3::uuid)
       ORDER BY id
       LIMIT $4::int + 1`,
      [workspaceId, stage, cursor, limit],
    );
    return r.rows;
  }

  /**
   * GUARDED MOVE + TRANSITIONS in one statement. Only rows whose version is unchanged since the snapshot
   * move. Under READ COMMITTED, a row being changed by a concurrent manual move is re-checked after its lock
   * is released and then fails the version predicate → not moved (manual wins). The transition is written
   * for exactly the rows that moved, with the snapshot's from_stage. Returns the moved ids.
   */
  async guardedBulkMove(
    db: Queryable,
    m: {
      workspaceId: string;
      jobId: string;
      targetStage: string;
      ids: string[];
      fromStages: string[];
      expectedVersions: number[];
    },
  ): Promise<string[]> {
    const r = await db.query<{ id: string }>(
      `WITH batch AS (
         SELECT * FROM unnest($1::uuid[], $2::text[], $3::bigint[])
                AS b(opportunity_id, from_stage, expected_version)
       ),
       moved AS (
         UPDATE opportunities o
         SET stage = $4, version = o.version + 1, updated_at = now()
         FROM batch b
         WHERE o.id = b.opportunity_id
           AND o.workspace_id = $5
           AND o.version = b.expected_version
         RETURNING o.id, b.from_stage
       ),
       ins AS (
         INSERT INTO opportunity_transitions (workspace_id, opportunity_id, from_stage, to_stage, source, bulk_job_id)
         SELECT $5, m.id, m.from_stage, $4, 'bulk', $6 FROM moved m
       )
       SELECT id FROM moved`,
      [m.ids, m.fromStages, m.expectedVersions, m.targetStage, m.workspaceId, m.jobId],
    );
    return r.rows.map((x) => x.id);
  }

  /**
   * SUBMIT-TIME COUNT, bounded: stops after `limit` (cap + 1) matches and never materialises the set. The
   * LIMIT bounds the rows returned, not the rows read: when fewer than `limit` rows match and the filter has
   * no usable index (status, value range), Postgres reads the whole workspace (~25 ms for 500K rows, warm).
   * The submit's statement_timeout (SNAPSHOT_COUNT_TIMEOUT_MS) bounds the worst case. Same predicates as the
   * snapshot read: not already in the target stage, the filter, and created_at <= now() (submit start).
   */
  async countForSnapshot(
    db: Queryable,
    q: { workspaceId: string; targetStage: string; filter: CanonicalFilter; limit: number },
  ): Promise<number> {
    const where = buildFilterSql(q.filter, 4);
    const r = await db.query<{ n: number }>(
      `SELECT count(*)::int AS n FROM (
         SELECT 1 FROM opportunities o
         WHERE o.workspace_id = $1 AND o.stage <> $2 ${where.sql} AND o.created_at <= now()
         LIMIT $3::int) s`,
      [q.workspaceId, q.targetStage, q.limit, ...where.params],
    );
    return r.rows[0].n;
  }

  /**
   * NEXT SNAPSHOT CHUNK: keyset scan in id order (ix_opp_ws_id) after the cursor, only rows that existed at
   * submission (created_at <= cutoff) and match the filter NOW. Each row's version is captured here; a
   * later edit makes the move phase skip it (version guard). No row locks are taken.
   */
  async nextSnapshotChunk(
    db: Queryable,
    q: {
      workspaceId: string;
      targetStage: string;
      filter: CanonicalFilter;
      cutoff: Date;
      cursor: string | null;
      limit: number;
    },
  ): Promise<SnapshotCandidate[]> {
    const where = buildFilterSql(q.filter, 6);
    const r = await db.query<SnapshotCandidate>(
      `SELECT o.id, o.stage, o.version
       FROM opportunities o
       WHERE o.workspace_id = $1 AND o.stage <> $2 ${where.sql}
         AND o.created_at <= $3
         AND ($4::uuid IS NULL OR o.id > $4::uuid)
       ORDER BY o.id
       LIMIT $5::int`,
      [q.workspaceId, q.targetStage, q.cutoff, q.cursor, q.limit, ...where.params],
    );
    return r.rows;
  }
}
