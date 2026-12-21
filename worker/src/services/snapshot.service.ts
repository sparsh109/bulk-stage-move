import type { ClaimedJob, Logger } from '@bulk/shared';
import {
  BulkJobItemRepository,
  BulkJobRepository,
  OpportunityRepository,
  SNAPSHOT_TRUNCATED,
  withTransaction,
} from '@bulk/shared/repositories';
import type { Pool } from 'pg';
import type { LoopOutcome, StepLoop } from './step-loop';

export interface SnapshotConfig {
  SNAPSHOT_CHUNK_SIZE: number;
  MAX_BULK_SIZE: number;
  LEASE_SECONDS: number;
  BATCH_LOCK_TIMEOUT_MS: number;
  BATCH_STATEMENT_TIMEOUT_MS: number;
}

export interface ChunkResult {
  outcome: 'progress' | 'done' | 'lost_lease';
  read: number;
  inserted: number;
}

export interface SnapshotHooks {
  /** Called after all writes of a chunk and BEFORE its COMMIT. Used only by the crash test hook. */
  beforeCommit?: () => void;
}

/** Sentinel for "rolled back on purpose". */
class LostLease extends Error {}

/**
 * The snapshot phase (spec §9.3): after a claim, before any move, the matching set is captured chunk by chunk
 * with a keyset cursor. Each chunk is ONE fenced transaction (items + cursor + total commit together), so a
 * crash resumes after the last committed chunk and a replayed chunk is harmless (ON CONFLICT DO NOTHING).
 */
export class SnapshotService {
  constructor(
    private readonly pool: Pool,
    private readonly jobs: BulkJobRepository,
    private readonly items: BulkJobItemRepository,
    private readonly opportunities: OpportunityRepository,
    private readonly loop: StepLoop,
    private readonly config: SnapshotConfig,
    private readonly logger: Logger,
    private readonly hooks: SnapshotHooks = {},
  ) {}

  /** Runs every remaining chunk. 'done' when the snapshot is complete (immediately if it already was). */
  async run(job: ClaimedJob, signal?: AbortSignal): Promise<LoopOutcome> {
    const log = this.logger.child({
      jobId: job.id,
      workspaceId: job.workspaceId,
      token: job.token,
      phase: 'snapshot',
    });
    let chunk = 0;
    const outcome = await this.loop.run(
      job,
      log,
      async () => {
        const started = Date.now();
        const r = await this.runChunk(job);
        if (r.outcome !== 'lost_lease' && r.read > 0) {
          chunk++;
          log.info(
            { chunk, read: r.read, inserted: r.inserted, ms: Date.now() - started },
            'snapshot chunk committed',
          );
        }
        return r.outcome;
      },
      signal,
    );
    if (outcome === 'done' && chunk > 0) log.info({ chunks: chunk }, 'snapshot done');
    return outcome;
  }

  /** ONE chunk in ONE transaction. */
  async runChunk(job: ClaimedJob): Promise<ChunkResult> {
    const c = this.config;
    try {
      return await withTransaction(
        this.pool,
        async (db) => {
          // (1) FENCE + HEARTBEAT, same as a move batch: 0 rows → we no longer own the job → write nothing.
          if (!(await this.jobs.fence(db, job.id, job.token, c.LEASE_SECONDS))) throw new LostLease();
          const st = await this.jobs.snapshotState(db, job.id);
          if (st.snapshot_done) return { outcome: 'done', read: 0, inserted: 0 };

          // (2) NEXT CHUNK in id order after the cursor, only rows that existed at submission.
          const rows = await this.opportunities.nextSnapshotChunk(db, {
            workspaceId: st.workspace_id,
            targetStage: st.target_stage,
            filter: st.filters,
            cutoff: st.snapshot_cutoff,
            cursor: st.snapshot_cursor,
            limit: c.SNAPSHOT_CHUNK_SIZE,
          });

          // Cap: rows that moved INTO the filter after submit can push the set past MAX_BULK_SIZE. Take only
          // up to the cap, finish the snapshot and leave a note; the job still runs (documented).
          const room = Math.max(0, c.MAX_BULK_SIZE - st.total_count);
          const truncated = rows.length > room;
          const taken = truncated ? rows.slice(0, room) : rows;

          // (3) ITEMS. ON CONFLICT DO NOTHING: a replayed chunk inserts nothing twice.
          const inserted = await this.items.insertSnapshotChunk(db, job.id, taken);

          // (4) CURSOR + TOTAL in the same transaction. A short chunk means the scan reached the end.
          const done = truncated || rows.length < c.SNAPSHOT_CHUNK_SIZE;
          await this.jobs.advanceSnapshot(db, job.id, {
            cursor: rows.at(-1)?.id ?? null,
            inserted,
            done,
            error: truncated ? SNAPSHOT_TRUNCATED : null,
          });
          if (truncated) this.logger.warn({ jobId: job.id, cap: c.MAX_BULK_SIZE }, SNAPSHOT_TRUNCATED);
          this.hooks.beforeCommit?.();
          return { outcome: done ? 'done' : 'progress', read: rows.length, inserted };
        },
        { lockTimeoutMs: c.BATCH_LOCK_TIMEOUT_MS, statementTimeoutMs: c.BATCH_STATEMENT_TIMEOUT_MS },
      );
    } catch (e) {
      if (e instanceof LostLease) return { outcome: 'lost_lease', read: 0, inserted: 0 };
      throw e;
    }
  }
}
