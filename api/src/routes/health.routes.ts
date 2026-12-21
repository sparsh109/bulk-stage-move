import { Router } from 'express';

/** Liveness and readiness. No workspace header. */
export function healthRoutes(isReady: () => boolean): Router {
  const router = Router();
  router.get('/healthz', (_req, res) => {
    res.status(200).json({ status: 'ok' });
  });
  router.get('/readyz', (_req, res) => {
    if (isReady()) res.status(200).json({ status: 'ready' });
    else res.status(503).json({ status: 'shutting_down' });
  });
  return router;
}
