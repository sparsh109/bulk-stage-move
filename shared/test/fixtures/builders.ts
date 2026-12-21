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
     SELECT $1, 'opp ' || g, $2::numeric, $3, $4::uuid, $5,
            coalesce($6::timestamptz, now()), coalesce($6::timestamptz, now())
     FROM generate_series(1, $7::int) g
     RETURNING id`,
    [
      workspaceId,
      seed.value ?? '100.00',
      seed.status ?? 'open',
      seed.ownerId ?? OWNER_A,
      seed.stage ?? 'qualified',
      seed.createdAt ?? null, // default: database time, comparable with a job's snapshot_cutoff
      n,
    ],
  );
  return r.rows.map((x) => x.id);
}

/**
 * Inserts a queued job directly, with its snapshot already taken (items for the given opportunity ids,
 * snapshot_done = true), bypassing HTTP and the snapshot phase. `createdAt` lets tests control claim order.
 */
export async function insertJob(
  workspaceId: string,
  opportunityIds: string[],
  opts: { targetStage?: string; createdAt?: string } = {},
): Promise<string> {
  const id = randomUUID();
  const pool = testPool();
  await pool.query(
    `INSERT INTO bulk_jobs (id, workspace_id, request_hash, filters, target_stage, status, total_count, created_at,
                            snapshot_cutoff, snapshot_done, matched_at_submit)
     VALUES ($1, $2, $3, '{}'::jsonb, $4, 'queued', $5, coalesce($6::timestamptz, now()),
             coalesce($6::timestamptz, now()), true, $5)`,
    [
      id,
      workspaceId,
      randomUUID(),
      opts.targetStage ?? 'proposal_sent',
      opportunityIds.length,
      opts.createdAt ?? null,
    ],
  );
  await pool.query(
    `INSERT INTO bulk_job_items (job_id, opportunity_id, from_stage, expected_version)
     SELECT $1, o.id, o.stage, o.version FROM opportunities o WHERE o.id = ANY($2::uuid[])`,
    [id, opportunityIds],
  );
  return id;
}

export async function jobRow(id: string) {
  return (await testPool().query(`SELECT * FROM bulk_jobs WHERE id = $1`, [id])).rows[0];
}

/** Make a job's lease look expired (as if its worker died). */
export async function expireLease(id: string): Promise<void> {
  await testPool().query(`UPDATE bulk_jobs SET locked_until = now() - interval '1 second' WHERE id = $1`, [
    id,
  ]);
}

/** Poll until `cond` holds (or fail after `timeoutMs`). */
export async function waitFor(cond: () => Promise<boolean>, timeoutMs = 30000, everyMs = 50): Promise<void> {
  const end = Date.now() + timeoutMs;
  while (Date.now() < end) {
    if (await cond()) return;
    await new Promise((r) => setTimeout(r, everyMs));
  }
  throw new Error('waitFor: timed out');
}
