/**
 * Proves: Part 1 foundation works — the X-Workspace-Id guard rejects missing/invalid/unknown workspaces
 * with the documented error body, so no handler can run unscoped. Without the guard every query would
 * receive an undefined workspace id.
 */
import { Controller, Get, INestApplication } from '@nestjs/common';
import request from 'supertest';
import { WorkspaceId } from '../apps/api/src/common/workspace.decorator';
import { createTestApp } from './helpers/app';
import { closeTestPool, resetDb } from './helpers/db';
import { createWorkspace } from './helpers/fixtures';

@Controller('__probe')
class ProbeController {
  @Get()
  get(@WorkspaceId() ws: string) {
    return { ws };
  }
}

let app: INestApplication;
beforeAll(async () => {
  app = await createTestApp({}, [ProbeController]);
});
afterAll(async () => {
  await app.close();
  await closeTestPool();
});
beforeEach(resetDb);

describe('workspace guard', () => {
  it('missing header → 400 INVALID_WORKSPACE_HEADER', async () => {
    const r = await request(app.getHttpServer()).get('/__probe');
    expect(r.status).toBe(400);
    expect(r.body).toEqual({ error: { code: 'INVALID_WORKSPACE_HEADER', message: expect.any(String) } });
  });

  it('non-uuid header → 400 INVALID_WORKSPACE_HEADER', async () => {
    const r = await request(app.getHttpServer()).get('/__probe').set('X-Workspace-Id', 'nope');
    expect(r.status).toBe(400);
    expect(r.body.error.code).toBe('INVALID_WORKSPACE_HEADER');
  });

  it('unknown workspace → 404 WORKSPACE_NOT_FOUND', async () => {
    const r = await request(app.getHttpServer())
      .get('/__probe')
      .set('X-Workspace-Id', '9b2f8a52-6c1e-4b8e-9f3a-2d7c1e5b4a90');
    expect(r.status).toBe(404);
    expect(r.body.error.code).toBe('WORKSPACE_NOT_FOUND');
  });

  it('known workspace → handler receives the id (lowercased)', async () => {
    const ws = await createWorkspace();
    const r = await request(app.getHttpServer()).get('/__probe').set('X-Workspace-Id', ws.toUpperCase());
    expect(r.status).toBe(200);
    expect(r.body).toEqual({ ws });
  });
});
