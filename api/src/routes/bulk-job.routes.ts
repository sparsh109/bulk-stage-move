import { Router } from 'express';
import type { BulkJobController } from '../controllers/bulk-job.controller';
import { validate } from '../middlewares/validate.middleware';
import { submitBulkJobBody } from '../schemas/bulk-job.schemas';

export function bulkJobRoutes(controller: BulkJobController): Router {
  const router = Router();
  router.post('/', validate(submitBulkJobBody, 'body'), controller.submit);
  router.get('/:id', controller.progress); // non-UUID ids → 404 in the service (cannot exist)
  return router;
}
