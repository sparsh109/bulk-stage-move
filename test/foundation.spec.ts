/**
 * Proves: Part 1 foundation works.
 *  - The X-Workspace-Id guard rejects missing/invalid/unknown workspaces with the documented error body,
 *    so no handler can run unscoped (without it every query would receive an undefined workspace id).
 *  - Manual move writes exactly one transition and bumps `version` — the bump is what makes an in-flight
 *    bulk job skip the record; without it bulk would silently overwrite manual edits.
 *  - Same-stage move is a no-op; list uses keyset pagination; other workspaces' rows are 404.
 */
import { Controller, Get, INestApplication } from '@nestjs/common';
import request from 'supertest';
import { WorkspaceId } from '../apps/api/src/common/workspace.decorator';
import { createTestApp } from './helpers/app';
import { closeTestPool, resetDb } from './helpers/db';
import { createWorkspace, insertOpportunities, OWNER_A } from './helpers/fixtures';
import { testPool } from './helpers/db';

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

const OWNER = OWNER_A;

describe('POST /opportunities', () => {
  it('creates with defaults and returns money as a string', async () => {
    const ws = await createWorkspace();
    const r = await request(app.getHttpServer())
      .post('/opportunities')
      .set('X-Workspace-Id', ws)
      .send({ name: 'Acme renewal', value: 1250.5, ownerId: OWNER });
    expect(r.status).toBe(201);
    expect(r.body).toEqual({
      id: expect.any(String),
      workspaceId: ws,
      name: 'Acme renewal',
      value: '1250.50',
      status: 'open',
      ownerId: OWNER,
      stage: 'new_lead',
      version: 1,
      createdAt: expect.stringMatching(/Z$/),
      updatedAt: expect.stringMatching(/Z$/),
    });
    const t = await testPool().query('SELECT count(*)::int AS n FROM opportunity_transitions');
    expect(t.rows[0].n).toBe(0); // a transition records a change, not a creation
  });

  it('accepts decimal strings and explicit stage/status', async () => {
    const ws = await createWorkspace();
    const r = await request(app.getHttpServer())
      .post('/opportunities')
      .set('X-Workspace-Id', ws)
      .send({ name: 'x', value: '1250.00', ownerId: OWNER, stage: 'qualified', status: 'won' });
    expect(r.status).toBe(201);
    expect(r.body).toMatchObject({ value: '1250.00', stage: 'qualified', status: 'won' });
  });

  it.each([
    [{ name: 'x', value: -1, ownerId: OWNER }],
    [{ name: 'x', value: '1.234', ownerId: OWNER }],
    [{ name: 'x', value: '10', ownerId: OWNER, stage: 'bogus' }],
    [{ name: 'x', value: '10', ownerId: 'not-a-uuid' }],
    [{ name: 'x', value: '10', ownerId: OWNER, extra: 1 }],
    [{ value: '10', ownerId: OWNER }],
  ])('rejects invalid body %j with 400 VALIDATION_ERROR', async (body) => {
    const ws = await createWorkspace();
    const r = await request(app.getHttpServer()).post('/opportunities').set('X-Workspace-Id', ws).send(body);
    expect(r.status).toBe(400);
    expect(r.body.error.code).toBe('VALIDATION_ERROR');
  });
});

describe('PATCH /opportunities/:id/stage (manual move)', () => {
  it('moves, bumps version and writes one manual transition', async () => {
    const ws = await createWorkspace();
    const [id] = await insertOpportunities(ws, 1, { stage: 'new_lead' });
    const r = await request(app.getHttpServer())
      .patch(`/opportunities/${id}/stage`)
      .set('X-Workspace-Id', ws)
      .send({ toStage: 'qualified' });
    expect(r.status).toBe(200);
    expect(r.body).toMatchObject({ id, stage: 'qualified', version: 2 });
    const t = await testPool().query('SELECT * FROM opportunity_transitions WHERE opportunity_id = $1', [id]);
    expect(t.rows).toHaveLength(1);
    expect(t.rows[0]).toMatchObject({
      workspace_id: ws,
      from_stage: 'new_lead',
      to_stage: 'qualified',
      source: 'manual',
      bulk_job_id: null,
    });
  });

  it('same stage is a no-op: 200, no transition, no version bump', async () => {
    const ws = await createWorkspace();
    const [id] = await insertOpportunities(ws, 1, { stage: 'qualified' });
    const r = await request(app.getHttpServer())
      .patch(`/opportunities/${id}/stage`)
      .set('X-Workspace-Id', ws)
      .send({ toStage: 'qualified' });
    expect(r.status).toBe(200);
    expect(r.body).toMatchObject({ stage: 'qualified', version: 1 });
    const t = await testPool().query('SELECT count(*)::int AS n FROM opportunity_transitions');
    expect(t.rows[0].n).toBe(0);
  });

  it('invalid target stage → 400', async () => {
    const ws = await createWorkspace();
    const [id] = await insertOpportunities(ws, 1);
    const r = await request(app.getHttpServer())
      .patch(`/opportunities/${id}/stage`)
      .set('X-Workspace-Id', ws)
      .send({ toStage: 'bogus' });
    expect(r.status).toBe(400);
  });

  it("unknown id, non-uuid id, or another workspace's opportunity → 404 and nothing changes", async () => {
    const wsA = await createWorkspace('A');
    const wsB = await createWorkspace('B');
    const [idA] = await insertOpportunities(wsA, 1, { stage: 'new_lead' });
    for (const id of [idA, 'not-a-uuid', '9b2f8a52-6c1e-4b8e-9f3a-2d7c1e5b4a90']) {
      const r = await request(app.getHttpServer())
        .patch(`/opportunities/${id}/stage`)
        .set('X-Workspace-Id', wsB)
        .send({ toStage: 'qualified' });
      expect(r.status).toBe(404);
      expect(r.body.error.code).toBe('OPPORTUNITY_NOT_FOUND');
    }
    const o = await testPool().query('SELECT stage, version FROM opportunities WHERE id = $1', [idA]);
    expect(o.rows[0]).toEqual({ stage: 'new_lead', version: 1 });
  });
});

describe('GET /opportunities', () => {
  it('lists one stage with keyset pagination, scoped to the workspace', async () => {
    const ws = await createWorkspace('A');
    const other = await createWorkspace('B');
    const ids = await insertOpportunities(ws, 5, { stage: 'qualified' });
    await insertOpportunities(ws, 3, { stage: 'new_lead' });
    await insertOpportunities(other, 4, { stage: 'qualified' });
    const sorted = [...ids].sort();

    const p1 = await request(app.getHttpServer())
      .get('/opportunities?stage=qualified&limit=2')
      .set('X-Workspace-Id', ws);
    expect(p1.status).toBe(200);
    expect(p1.body.items.map((o: { id: string }) => o.id)).toEqual(sorted.slice(0, 2));
    expect(p1.body.nextCursor).toBe(sorted[1]);

    const p2 = await request(app.getHttpServer())
      .get(`/opportunities?stage=qualified&limit=2&cursor=${p1.body.nextCursor}`)
      .set('X-Workspace-Id', ws);
    expect(p2.body.items.map((o: { id: string }) => o.id)).toEqual(sorted.slice(2, 4));

    const p3 = await request(app.getHttpServer())
      .get(`/opportunities?stage=qualified&limit=2&cursor=${p2.body.nextCursor}`)
      .set('X-Workspace-Id', ws);
    expect(p3.body.items.map((o: { id: string }) => o.id)).toEqual(sorted.slice(4));
    expect(p3.body.nextCursor).toBeNull();
  });

  it('defaults limit to 50 and validates stage / limit', async () => {
    const ws = await createWorkspace();
    await insertOpportunities(ws, 60, { stage: 'qualified' });
    const r = await request(app.getHttpServer())
      .get('/opportunities?stage=qualified')
      .set('X-Workspace-Id', ws);
    expect(r.body.items).toHaveLength(50);
    expect(r.body.nextCursor).not.toBeNull();
    for (const q of ['', '?stage=bogus', '?stage=qualified&limit=201', '?stage=qualified&limit=0']) {
      const bad = await request(app.getHttpServer()).get(`/opportunities${q}`).set('X-Workspace-Id', ws);
      expect(bad.status).toBe(400);
    }
  });
});
