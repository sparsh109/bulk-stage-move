/** Proves: workspace scoping on the HTTP API — another workspace's opportunity is a 404 and lists never leak. */
import type { Express } from 'express';
import request from 'supertest';
import { closeTestPool, createWorkspace, insertOpportunities, resetDb } from '@bulk/shared/fixtures';
import { buildTestApp } from '../helpers/app';

let app: Express;
beforeAll(() => {
  app = buildTestApp();
});
afterAll(closeTestPool);
beforeEach(resetDb);

describe('HTTP workspace scoping', () => {
  it("another workspace's opportunity is 404 and list never leaks rows", async () => {
    const a = await createWorkspace('A');
    const b = await createWorkspace('B');
    const [oa] = await insertOpportunities(a, 3, { stage: 'qualified' });
    const patch = await request(app)
      .patch(`/opportunities/${oa}/stage`)
      .set('X-Workspace-Id', b)
      .send({ toStage: 'negotiation' });
    expect(patch.status).toBe(404);
    const list = await request(app).get('/opportunities?stage=qualified').set('X-Workspace-Id', b);
    expect(list.body.items).toEqual([]);
  });
});
