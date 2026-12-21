import { randomUUID } from 'node:crypto';
import { testPool } from './db';

export const OWNER_A = '00000000-0000-4000-8000-00000000000a';
export const OWNER_B = '00000000-0000-4000-8000-00000000000b';

export async function createWorkspace(name = 'ws'): Promise<string> {
  const id = randomUUID();
  await testPool().query('INSERT INTO workspaces (id, name) VALUES ($1, $2)', [id, name]);
  return id;
}

export interface OppSeed {
  stage?: string;
  status?: string;
  value?: string;
  ownerId?: string;
  createdAt?: string;
}

/** Bulk-insert `n` opportunities directly (fast; no transitions). Returns ids in insertion order. */
export async function insertOpportunities(
  workspaceId: string,
  n: number,
  seed: OppSeed = {},
): Promise<string[]> {
  const r = await testPool().query<{ id: string }>(
    `INSERT INTO opportunities (workspace_id, name, value, status, owner_id, stage, created_at, updated_at)
     SELECT $1, 'opp ' || g, $2::numeric, $3, $4::uuid, $5, $6::timestamptz, $6::timestamptz
     FROM generate_series(1, $7::int) g
     RETURNING id`,
    [
      workspaceId,
      seed.value ?? '100.00',
      seed.status ?? 'open',
      seed.ownerId ?? OWNER_A,
      seed.stage ?? 'qualified',
      seed.createdAt ?? new Date().toISOString(),
      n,
    ],
  );
  return r.rows.map((x) => x.id);
}
