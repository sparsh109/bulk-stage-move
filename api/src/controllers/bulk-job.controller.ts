import type { Request, Response } from 'express';
import { inputOf, workspaceOf } from '../middlewares/locals';
import type { SubmitBulkJobInput } from '../schemas/bulk-job.schemas';
import type { BulkJobService } from '../services/bulk-job.service';

/** Accept → one service call → respond. Errors propagate to the error middleware (Express 5). */
export class BulkJobController {
  constructor(private readonly service: BulkJobService) {}

  /** 202 for a new job AND for a replay of an identical active request. */
  submit = async (_req: Request, res: Response): Promise<void> => {
    const { filter, targetStage } = inputOf<SubmitBulkJobInput>(res);
    const result = await this.service.submit(workspaceOf(res), filter, targetStage);
    if (result.replayed) res.setHeader('Idempotent-Replayed', 'true');
    else res.setHeader('Location', `/bulk-jobs/${result.jobId}`);
    res.status(202).json(result);
  };

  progress = async (req: Request, res: Response): Promise<void> => {
    res.status(200).json(await this.service.getProgress(workspaceOf(res), String(req.params.id)));
  };
}
