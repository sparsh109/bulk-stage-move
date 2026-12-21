import { isUuid, Logger, normalizeMoney, NotFoundError, Stage } from '@bulk/shared';
import { OpportunityRepository, TransitionRepository, withTransaction } from '@bulk/shared/repositories';
import type { Pool } from 'pg';
import { OpportunityView, toOpportunityView } from '../domains/opportunity.view';
import type { CreateOpportunityInput } from '../schemas/opportunity.schemas';

const notFound = () => new NotFoundError('OPPORTUNITY_NOT_FOUND', 'Opportunity not found');

export interface OpportunityPage {
  items: OpportunityView[];
  nextCursor: string | null;
}

export class OpportunityService {
  constructor(
    private readonly pool: Pool,
    private readonly opportunities: OpportunityRepository,
    private readonly transitions: TransitionRepository,
    private readonly logger: Logger,
  ) {}

  async create(workspaceId: string, input: CreateOpportunityInput): Promise<OpportunityView> {
    const row = await this.opportunities.insert(this.pool, {
      workspaceId,
      name: input.name,
      value: normalizeMoney(input.value) as string, // validated by the schema
      status: input.status ?? 'open',
      ownerId: input.ownerId.toLowerCase(),
      stage: input.stage ?? 'new_lead',
    });
    return toOpportunityView(row);
  }

  /**
   * Manual move. Unconditional — manual always wins over bulk. It bumps `version`, which makes the version
   * guard of any in-flight bulk batch skip this record (bulk never overwrites later intent).
   */
  async moveStage(workspaceId: string, id: string, toStage: Stage): Promise<OpportunityView> {
    if (!isUuid(id)) throw notFound(); // cannot exist; avoids a 22P02 cast error
    return withTransaction(this.pool, async (db) => {
      // Row lock: serialises with any bulk batch touching this row (we wait at most one batch commit),
      // and makes `before.stage` exactly the stage we are replacing.
      const before = await this.opportunities.lockForUpdate(db, workspaceId, id);
      if (!before) throw notFound();
      // No-op: no transition and no version bump (nothing changed, so no in-flight bulk should skip it).
      if (before.stage === toStage) return toOpportunityView(before);
      const after = await this.opportunities.manualMove(db, workspaceId, id, toStage);
      // Audit row in the same transaction as the change: never a move without its transition.
      await this.transitions.insertManual(db, {
        workspaceId,
        opportunityId: id,
        fromStage: before.stage,
        toStage,
      });
      this.logger.debug({ workspaceId, opportunityId: id, from: before.stage, to: toStage }, 'manual move');
      return toOpportunityView(after);
    });
  }

  async list(workspaceId: string, stage: Stage, limit: number, cursor?: string): Promise<OpportunityPage> {
    const rows = await this.opportunities.listByStage(
      this.pool,
      workspaceId,
      stage,
      limit,
      cursor?.toLowerCase() ?? null,
    );
    const page = rows.slice(0, limit);
    return {
      items: page.map(toOpportunityView),
      nextCursor: rows.length > limit ? page[page.length - 1].id : null,
    };
  }
}
