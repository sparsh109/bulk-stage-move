import { Router } from 'express';
import type { OpportunityController } from '../controllers/opportunity.controller';
import { validate } from '../middlewares/validate.middleware';
import { createOpportunityBody, listOpportunitiesQuery, moveStageBody } from '../schemas/opportunity.schemas';

export function opportunityRoutes(controller: OpportunityController): Router {
  const router = Router();
  router.post('/', validate(createOpportunityBody, 'body'), controller.create);
  router.patch('/:id/stage', validate(moveStageBody, 'body'), controller.move);
  router.get('/', validate(listOpportunitiesQuery, 'query'), controller.list);
  return router;
}
