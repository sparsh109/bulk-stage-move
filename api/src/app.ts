import type { Logger } from '@bulk/shared';
import type { Queryable, WorkspaceRepository } from '@bulk/shared/repositories';
import express, { Express, RequestHandler } from 'express';
import type { BulkJobController } from './controllers/bulk-job.controller';
import type { OpportunityController } from './controllers/opportunity.controller';
import { errorMiddleware } from './middlewares/error.middleware';
import { notFoundMiddleware } from './middlewares/not-found.middleware';
import { requestLogger } from './middlewares/request-logger.middleware';
import { workspaceMiddleware } from './middlewares/workspace.middleware';
import { bulkJobRoutes } from './routes/bulk-job.routes';
import { healthRoutes } from './routes/health.routes';
import { opportunityRoutes } from './routes/opportunity.routes';

export interface HttpAppDeps {
  logger: Logger;
  db: Queryable;
  workspaces: WorkspaceRepository;
  opportunityController: OpportunityController;
  bulkJobController: BulkJobController;
  /** shutdown.middleware: runs first in the chain (graceful shutdown); a pass-through when absent. */
  gate?: RequestHandler;
  isReady?: () => boolean;
}

/** Builds the Express app: middleware order, routers, 404 and the error handler. */
export class HttpApp {
  constructor(private readonly deps: HttpAppDeps) {}

  build(): Express {
    const d = this.deps;
    const app = express();
    app.disable('x-powered-by');
    if (d.gate) app.use(d.gate);
    app.use(requestLogger(d.logger));
    app.use(express.json({ limit: '100kb' }));
    app.use(healthRoutes(d.isReady ?? (() => true)));
    // Workspace resolution is mounted on the tenant routers only, so an unknown path is a plain 404.
    const workspace = workspaceMiddleware(d.workspaces, d.db);
    app.use('/opportunities', workspace, opportunityRoutes(d.opportunityController));
    app.use('/bulk-jobs', workspace, bulkJobRoutes(d.bulkJobController));
    app.use(notFoundMiddleware);
    app.use(errorMiddleware(d.logger));
    return app;
  }
}
