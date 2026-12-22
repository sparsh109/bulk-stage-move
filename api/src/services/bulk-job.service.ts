import { createHash, randomUUID } from 'node:crypto';
import {
  BulkJobSummaryRow,
  CanonicalFilter,
  FilterTooBroadError,
  isUuid,
  Logger,
  normalizeMoney,
  NotFoundError,
  ServiceUnavailableError,
  Stage,
} from '@bulk/shared';
import { BulkJobRepository, OpportunityRepository, withTransaction } from '@bulk/shared/repositories';
import type { Pool } from 'pg';
import {
  derivePhase,
  deriveHealth,
  itemsPerSecond,
  JobHealth,
  JobPhase,
  jobSize,
} from '../domains/bulk-job.health';
import type { BulkFilterInput } from '../schemas/bulk-job.schemas';

/** Tells a worker that a job exists (BulkJobDispatcher in production). Ownership is decided in Postgres. */
export interface JobDispatcher {
  dispatch(bulkJobId: string, workspaceId: string): Promise<unknown>;
}

export interface BulkJobServiceConfig {
  MAX_BULK_SIZE: number;
  SNAPSHOT_COUNT_TIMEOUT_MS: number;
}

export interface SubmitResult {
  jobId: string;
  status: string;
  totalCount: number;
  createdAt: string;
  replayed: boolean;
}

export interface BulkJobProgress {
  jobId: string;
  workspaceId: string;
  status: string;
  health: JobHealth;
  /** snapshotting / moving while processing; null otherwise. */
  phase: JobPhase;
  targetStage: string;
  filter: CanonicalFilter;
  /** Final once the snapshot is done; until then the count seen at submit. */
  totalCount: number;
  matchedAtSubmit: number | null;
  snapshottedCount: number;
  movedCount: number;
  skippedCount: number;
  /** null while the snapshot is not done (the total is not final yet). */
  remainingCount: number | null;
  attemptCount: number;
  itemsPerSecond: number | null;
  createdAt: string;
  startedAt: string | null;
  lastProgressAt: string | null;
  leaseExpiresAt: string | null;
  completedAt: string | null;
  blockedByJobId: string | null;
  error: string | null;
}

type TryCreate = { kind: 'created'; result: SubmitResult } | { kind: 'conflict' };

const toResult = (j: BulkJobSummaryRow, replayed: boolean): SubmitResult => ({
  jobId: j.id,
  status: j.status,
  totalCount: jobSize(j),
  createdAt: j.created_at.toISOString(),
  replayed,
});
const iso = (d: Date | null) => (d ? d.toISOString() : null);

export class BulkJobService {
  constructor(
    private readonly pool: Pool,
    private readonly jobs: BulkJobRepository,
    private readonly opportunities: OpportunityRepository,
    private readonly dispatcher: JobDispatcher,
    private readonly config: BulkJobServiceConfig,
    private readonly logger: Logger,
  ) {}

  /**
   * Two requests that mean the same operation must canonicalise identically. Keys are emitted in a FIXED
   * order (object insertion order) and only when present, so JSON.stringify is deterministic.
   * Input is already validated by the schema.
   */
  static canonicalizeFilter(f: BulkFilterInput): CanonicalFilter {
    const money = (v: string | number) => {
      const m = normalizeMoney(v);
      if (m === null) throw new Error(`invalid amount: ${v}`); // the schema makes this unreachable
      return m;
    };
    const c: CanonicalFilter = {};
    if (f.stage !== undefined) c.stage = f.stage;
    if (f.ownerId !== undefined) c.ownerId = f.ownerId.toLowerCase();
    if (f.status !== undefined) c.status = f.status;
    if (f.valueMin !== undefined) c.valueMin = money(f.valueMin);
    if (f.valueMax !== undefined) c.valueMax = money(f.valueMax);
    if (f.createdFrom !== undefined) c.createdFrom = new Date(f.createdFrom).toISOString();
    if (f.createdTo !== undefined) c.createdTo = new Date(f.createdTo).toISOString();
    return c;
  }

  /** Server-side idempotency key: SHA-256 of the canonical request (versioned, workspace-scoped). */
  static requestHash(workspaceId: string, filter: CanonicalFilter, targetStage: string): string {
    const payload = { v: 1, workspaceId: workspaceId.toLowerCase(), filter, targetStage };
    return createHash('sha256').update(JSON.stringify(payload)).digest('hex');
  }

  /** Always resolves to a job (new or replayed) or throws 422/503. 202, never 409. */
  async submit(workspaceId: string, rawFilter: BulkFilterInput, targetStage: Stage): Promise<SubmitResult> {
    const filter = BulkJobService.canonicalizeFilter(rawFilter);
    const hash = BulkJobService.requestHash(workspaceId, filter, targetStage);

    for (let attempt = 1; attempt <= 3; attempt++) {
      const r = await this.tryCreate(workspaceId, filter, targetStage, hash);
      if (r.kind === 'created') {
        this.logger.info(
          { workspaceId, jobId: r.result.jobId, total: r.result.totalCount },
          'bulk job created',
        );
        // AFTER the commit (tryCreate has returned): a worker must never receive a job it cannot see yet.
        // A job born completed has nothing to run.
        if (r.result.status !== 'completed') await this.dispatch(r.result.jobId, workspaceId);
        return r.result;
      }
      // Conflict: an identical job is (or just was) active. Return it — a retry gets the same answer as the
      // original request: 202, never 409.
      const existing = await this.jobs.findActiveByHash(this.pool, workspaceId, hash);
      if (existing) {
        // Dispatch again: a no-op while the message exists (dedupe by jobId), and it heals a message that was
        // lost (failed dispatch, Redis data loss) without waiting for the sweep.
        await this.dispatch(existing.id, workspaceId);
        return toResult(existing, true);
      }
      // The active job finished between our conflict and our read → try to create again.
    }
    // Practically unreachable: needs an identical job to finish inside each of 3 tiny windows.
    throw new ServiceUnavailableError('RETRY_LATER', 'Please retry the request');
  }

  /**
   * Never fails the request: the job is already committed in Postgres, which is the source of truth. If Redis is
   * down or slow (bounded by DISPATCH_TIMEOUT_MS), the worker's sweep dispatches the job later.
   */
  private async dispatch(jobId: string, workspaceId: string): Promise<void> {
    try {
      const result = await this.dispatcher.dispatch(jobId, workspaceId);
      this.logger.debug({ jobId, workspaceId, result }, 'bulk job dispatched');
    } catch (err) {
      this.logger.warn({ err, jobId, workspaceId }, 'dispatch failed; the sweep will dispatch this job');
    }
  }

  /** Progress of one job, as committed. 404 if it does not exist in this workspace. */
  async getProgress(workspaceId: string, id: string): Promise<BulkJobProgress> {
    const notFound = new NotFoundError('BULK_JOB_NOT_FOUND', 'Bulk job not found');
    if (!isUuid(id)) throw notFound;
    const j = await this.jobs.findForProgress(this.pool, workspaceId, id);
    if (!j) throw notFound;
    const health = deriveHealth({ status: j.status, lockedUntil: j.locked_until }, j.db_now, j.blocked_by);
    const processed = j.moved_count + j.skipped_count;
    return {
      jobId: j.id,
      workspaceId: j.workspace_id,
      status: j.status,
      health,
      phase: derivePhase(j.status, j.snapshot_done),
      targetStage: j.target_stage,
      filter: j.filters,
      totalCount: jobSize(j),
      matchedAtSubmit: j.matched_at_submit,
      snapshottedCount: j.total_count,
      movedCount: j.moved_count,
      skippedCount: j.skipped_count,
      remainingCount: j.snapshot_done ? j.total_count - processed : null,
      attemptCount: j.attempt_count,
      itemsPerSecond: itemsPerSecond(processed, j.started_at, j.completed_at ?? j.db_now),
      createdAt: j.created_at.toISOString(),
      startedAt: iso(j.started_at),
      lastProgressAt: iso(j.last_progress_at),
      leaseExpiresAt: j.status === 'processing' ? iso(j.locked_until) : null,
      completedAt: iso(j.completed_at),
      blockedByJobId: health === 'waiting' ? j.blocked_by : null,
      error: j.error,
    };
  }

  /**
   * One transaction, O(1) in the job size (spec §9.2): the job row is inserted FIRST so a concurrent identical
   * submit blocks on uq_active_request (and then sees a conflict) instead of counting a second time. The
   * items are NOT written here: the worker's snapshot phase captures them in chunks.
   * Too broad → FilterTooBroadError is thrown inside the transaction, so the job row rolls back with it.
   */
  private async tryCreate(
    workspaceId: string,
    filter: CanonicalFilter,
    targetStage: string,
    hash: string,
  ): Promise<TryCreate> {
    const cap = this.config.MAX_BULK_SIZE;
    return withTransaction(
      this.pool,
      async (db) => {
        const id = randomUUID();
        const inserted = await this.jobs.insertIfAbsent(db, {
          id,
          workspaceId,
          requestHash: hash,
          filter,
          targetStage,
        });
        if (!inserted) return { kind: 'conflict' }; // nothing was written; COMMIT is a no-op
        // Bounded count (LIMIT cap+1): detects "too broad" without counting or materialising the whole match.
        const matched = await this.opportunities.countForSnapshot(db, {
          workspaceId,
          targetStage,
          filter,
          limit: cap + 1,
        });
        if (matched > cap) throw new FilterTooBroadError(cap);
        const row =
          matched === 0
            ? await this.jobs.completeEmpty(db, id) // nothing to do: born completed
            : await this.jobs.setMatchedAtSubmit(db, id, matched);
        return { kind: 'created', result: toResult(row, false) };
      },
      // Bounds the count so a pathological filter cannot hold a connection indefinitely.
      { statementTimeoutMs: this.config.SNAPSHOT_COUNT_TIMEOUT_MS },
    );
  }
}
