import { randomUUID } from 'node:crypto';
import { Pool } from 'pg';
import { runBatch } from '../../apps/worker/src/batch-processor';
import { ClaimedJob } from '../../apps/worker/src/job-claimer';
import { AppConfig, loadConfig } from '@app/domain/config';
import { testPool } from './db';

/** Worker config for tests: small, fast, deterministic. */
export function workerCfg(overrides: Partial<AppConfig> = {}): AppConfig {
  return {
    ...loadConfig(),
    BATCH_SIZE: 100,
    BATCH_PAUSE_MS: 0,
    LEASE_SECONDS: 2,
    BATCH_STATEMENT_TIMEOUT_MS: 1500,
    BATCH_LOCK_TIMEOUT_MS: 500,
    POLL_INTERVAL_MS: 50,
    ...overrides,
  };
}

/**
 * Inserts a queued job directly with a snapshot of the given opportunity ids (as the API would),
 * bypassing HTTP. `createdAt` lets tests control claim order.
 */
export async function insertJob(
  workspaceId: string,
  opportunityIds: string[],
  opts: { targetStage?: string; createdAt?: string } = {},
): Promise<string> {
  const id = randomUUID();
  const pool = testPool();
  await pool.query(
    `INSERT INTO bulk_jobs (id, workspace_id, request_hash, filters, target_stage, status, total_count, created_at)
     VALUES ($1, $2, $3, '{}'::jsonb, $4, 'queued', $5, coalesce($6::timestamptz, now()))`,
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

/** Drives a claimed job with runBatch until it completes (or the lease is lost). */
export async function runToCompletion(
  pool: Pool,
  job: ClaimedJob,
  cfg: AppConfig,
): Promise<'completed' | 'lost_lease'> {
  for (let i = 0; i < 100_000; i++) {
    const r = await runBatch(pool, job, cfg);
    if (r.outcome !== 'progress') return r.outcome;
  }
  throw new Error('runToCompletion: too many batches');
}
