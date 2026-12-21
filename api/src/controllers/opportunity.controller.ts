import type { Request, Response } from 'express';
import { inputOf, workspaceOf } from '../middlewares/locals';
import type {
  CreateOpportunityInput,
  ListOpportunitiesInput,
  MoveStageInput,
} from '../schemas/opportunity.schemas';
import type { OpportunityService } from '../services/opportunity.service';

/** Accept → one service call → respond. Errors propagate to the error middleware (Express 5). */
export class OpportunityController {
  constructor(private readonly service: OpportunityService) {}

  create = async (_req: Request, res: Response): Promise<void> => {
    const opportunity = await this.service.create(workspaceOf(res), inputOf<CreateOpportunityInput>(res));
    res.status(201).json(opportunity);
  };

  move = async (req: Request, res: Response): Promise<void> => {
    const { toStage } = inputOf<MoveStageInput>(res);
    res.status(200).json(await this.service.moveStage(workspaceOf(res), String(req.params.id), toStage));
  };

  list = async (_req: Request, res: Response): Promise<void> => {
    const q = inputOf<ListOpportunitiesInput>(res);
    res.status(200).json(await this.service.list(workspaceOf(res), q.stage, q.limit ?? 50, q.cursor));
  };
}
