import { HttpStatus, Inject, Injectable } from '@nestjs/common';
import { Pool } from 'pg';
import { PG_POOL } from '@app/db/pool';
import { withTransaction } from '@app/db/tx';
import { normalizeMoney } from '@app/domain/money';
import { Stage } from '@app/domain/stages';
import { ApiError } from '../common/api-error';
import { CreateOpportunityDto } from './dto/create-opportunity.dto';
import { OpportunityRow, toOpportunityDto } from './opportunity.mapper';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const notFound = () => new ApiError(HttpStatus.NOT_FOUND, 'OPPORTUNITY_NOT_FOUND', 'Opportunity not found');

@Injectable()
export class OpportunitiesService {
  constructor(@Inject(PG_POOL) private readonly pool: Pool) {}

  async create(workspaceId: string, dto: CreateOpportunityDto) {
    // No transition row on create: a transition records a stage *change*.
    const r = await this.pool.query<OpportunityRow>(
      `INSERT INTO opportunities (workspace_id, name, value, status, owner_id, stage)
       VALUES ($1, $2, $3::numeric, $4, $5, $6)
       RETURNING *`,
      [
        workspaceId,
        dto.name,
        normalizeMoney(dto.value),
        dto.status ?? 'open',
        dto.ownerId.toLowerCase(),
        dto.stage ?? 'new_lead',
      ],
    );
    return toOpportunityDto(r.rows[0]);
  }

  /**
   * Manual move. Unconditional — manual always wins over bulk. It bumps `version`, which makes the
   * version guard of any in-flight bulk batch skip this record (bulk never overwrites later intent).
   */
  async moveStage(workspaceId: string, id: string, toStage: Stage) {
    if (!UUID_RE.test(id)) throw notFound(); // cannot exist; avoid a 22P02 cast error
    return withTransaction(this.pool, async (c) => {
      // Lock the row: serialises with any bulk batch touching it (we wait at most one batch commit),
      // and makes from_stage below exactly the stage we are replacing.
      const cur = await c.query<OpportunityRow>(
        `SELECT * FROM opportunities WHERE id = $1 AND workspace_id = $2 FOR UPDATE`,
        [id, workspaceId],
      );
      if (cur.rowCount === 0) throw notFound();
      const before = cur.rows[0];
      // No-op: no transition and no version bump (nothing changed, so no in-flight bulk should skip it).
      if (before.stage === toStage) return toOpportunityDto(before);

      const upd = await c.query<OpportunityRow>(
        `UPDATE opportunities SET stage = $3, version = version + 1, updated_at = now()
         WHERE id = $1 AND workspace_id = $2
         RETURNING *`,
        [id, workspaceId, toStage],
      );
      // Audit row in the same transaction as the change: never a move without its transition.
      await c.query(
        `INSERT INTO opportunity_transitions (workspace_id, opportunity_id, from_stage, to_stage, source)
         VALUES ($1, $2, $3, $4, 'manual')`,
        [workspaceId, id, before.stage, toStage],
      );
      return toOpportunityDto(upd.rows[0]);
    });
  }

  async list(workspaceId: string, stage: Stage, limit: number, cursor?: string) {
    // Keyset pagination on ix_opp_ws_stage (workspace_id, stage, id): no OFFSET scan, stable under
    // concurrent inserts. Fetch limit+1 to know whether another page exists.
    const r = await this.pool.query<OpportunityRow>(
      `SELECT * FROM opportunities
       WHERE workspace_id = $1 AND stage = $2 AND ($3::uuid IS NULL OR id > $3::uuid)
       ORDER BY id
       LIMIT $4::int + 1`,
      [workspaceId, stage, cursor?.toLowerCase() ?? null, limit],
    );
    const rows = r.rows.slice(0, limit);
    return {
      items: rows.map(toOpportunityDto),
      nextCursor: r.rows.length > limit ? rows[rows.length - 1].id : null,
    };
  }
}
