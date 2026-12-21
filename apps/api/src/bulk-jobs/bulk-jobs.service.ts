import { HttpStatus, Inject, Injectable } from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import { Pool } from 'pg';
import { PG_POOL } from '@app/db/pool';
import { APP_CONFIG, AppConfig } from '@app/domain/config';
import { deriveHealth } from '@app/domain/job-health';
import { ApiError } from '../common/api-error';
import { CanonicalFilter, canonicalizeFilter, requestHash } from './canonicalize';
import { CreateBulkJobDto } from './dto/create-bulk-job.dto';
import { buildFilterSql } from './filter-sql';

export interface SubmitResult {
  jobId: string;
  status: string;
  totalCount: number;
  createdAt: string;
  replayed: boolean;
}

type TryCreate = { kind: 'created'; result: SubmitResult } | { kind: 'conflict' } | { kind: 'tooBroad' };

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const invalid = (message: string) => new ApiError(HttpStatus.BAD_REQUEST, 'VALIDATION_ERROR', message);
const cents = (m: string) => BigInt(m.replace('.', '')); // canonical money always has exactly 2 decimals

interface JobRow {
  id: string;
  status: string;
  total_count: number;
  created_at: Date;
}

const toResult = (j: JobRow, replayed: boolean): SubmitResult => ({
  jobId: j.id,
  status: j.status,
  totalCount: j.total_count,
  createdAt: j.created_at.toISOString(),
  replayed,
});

@Injectable()
export class BulkJobsService {
  constructor(
    @Inject(PG_POOL) private readonly pool: Pool,
    @Inject(APP_CONFIG) private readonly cfg: AppConfig,
  ) {}

  /** Validates, canonicalises and submits. Always resolves to a job (new or replayed) or throws 4xx/503. */
  async submit(workspaceId: string, dto: CreateBulkJobDto): Promise<SubmitResult> {
    const filter = this.validateAndCanonicalize(dto);
    const hash = requestHash(workspaceId, filter, dto.targetStage);

    for (let attempt = 1; attempt <= 3; attempt++) {
      const r = await this.tryCreate(workspaceId, filter, dto.targetStage, hash);
      if (r.kind === 'created') return r.result;
      if (r.kind === 'tooBroad') {
        throw new ApiError(
          HttpStatus.UNPROCESSABLE_ENTITY,
          'FILTER_TOO_BROAD',
          `Filter matches more than ${this.cfg.MAX_BULK_SIZE} opportunities`,
        );
      }
      // Conflict: an identical job is (or just was) active. Return it — a retry gets the same answer
      // as the original request: 202, never 409.
      const existing = await this.pool.query<JobRow>(
        `SELECT id, status, total_count, created_at FROM bulk_jobs
         WHERE workspace_id = $1 AND request_hash = $2 AND status IN ('queued','processing')
         ORDER BY created_at DESC LIMIT 1`,
        [workspaceId, hash],
      );
      if (existing.rowCount) return toResult(existing.rows[0], true);
      // The active job finished between our conflict and our read → try to create again.
    }
    // Practically unreachable: needs an identical job to finish inside each of 3 tiny windows.
    throw new ApiError(HttpStatus.SERVICE_UNAVAILABLE, 'RETRY_LATER', 'Please retry the request');
  }

  /** Progress of one job, as committed. 404 if it does not exist in this workspace. */
  async getProgress(workspaceId: string, id: string) {
    const notFound = new ApiError(HttpStatus.NOT_FOUND, 'BULK_JOB_NOT_FOUND', 'Bulk job not found');
    if (!UUID_RE.test(id)) throw notFound;
    // One query: the job, DB time (health never uses the API clock), and the job blocking it, if any.
    // blocked_by mirrors the claim predicate: a queued job is blocked by ANY processing job of its
    // workspace (live or stalled); for a processing job only a live one would matter (cannot exist).
    const r = await this.pool.query(
      `SELECT j.*, now() AS db_now,
         (SELECT a.id FROM bulk_jobs a
          WHERE a.workspace_id = j.workspace_id AND a.id <> j.id
            AND a.status = 'processing'
            AND (j.status = 'queued' OR a.locked_until > now())
          LIMIT 1) AS blocked_by
       FROM bulk_jobs j
       WHERE j.id = $1 AND j.workspace_id = $2`,
      [id, workspaceId],
    );
    if (r.rowCount === 0) throw notFound;
    const j = r.rows[0];
    const health = deriveHealth({
      status: j.status,
      lockedUntil: j.locked_until,
      dbNow: j.db_now,
      blockedBy: j.blocked_by,
    });
    const processed = j.moved_count + j.skipped_count;
    const end: Date = j.completed_at ?? j.db_now;
    const seconds = j.started_at ? (end.getTime() - j.started_at.getTime()) / 1000 : 0;
    const iso = (d: Date | null) => (d ? d.toISOString() : null);
    return {
      jobId: j.id,
      workspaceId: j.workspace_id,
      status: j.status,
      health,
      targetStage: j.target_stage,
      filter: j.filters,
      totalCount: j.total_count,
      movedCount: j.moved_count,
      skippedCount: j.skipped_count,
      remainingCount: j.total_count - processed,
      attemptCount: j.attempt_count,
      itemsPerSecond: j.started_at && seconds > 0 ? Math.round((processed / seconds) * 10) / 10 : null,
      createdAt: iso(j.created_at),
      startedAt: iso(j.started_at),
      lastProgressAt: iso(j.last_progress_at),
      leaseExpiresAt: j.status === 'processing' ? iso(j.locked_until) : null,
      completedAt: iso(j.completed_at),
      blockedByJobId: health === 'waiting' ? j.blocked_by : null,
      error: j.error,
    };
  }

  private validateAndCanonicalize(dto: CreateBulkJobDto): CanonicalFilter {
    const f = dto.filter;
    if (Object.values(f).every((v) => v === undefined)) {
      throw invalid('filter must contain at least one field'); // guards against "move everything"
    }
    if (f.stage !== undefined && f.stage === dto.targetStage) {
      throw invalid('filter.stage must differ from targetStage');
    }
    for (const k of ['createdFrom', 'createdTo'] as const) {
      if (f[k] !== undefined && Number.isNaN(new Date(f[k] as string).getTime())) {
        throw invalid(`filter.${k} is not a valid date`);
      }
    }
    const c = canonicalizeFilter(f);
    if (c.valueMin !== undefined && c.valueMax !== undefined && cents(c.valueMin) > cents(c.valueMax)) {
      throw invalid('filter.valueMin must be <= filter.valueMax');
    }
    if (c.createdFrom !== undefined && c.createdTo !== undefined && !(c.createdFrom < c.createdTo)) {
      throw invalid('filter.createdFrom must be < filter.createdTo'); // ISO UTC strings compare correctly
    }
    return c;
  }

  /**
   * One transaction; the job row is inserted FIRST so a concurrent identical submit blocks on
   * uq_active_request (and then sees a conflict) instead of building a second snapshot.
   */
  private async tryCreate(
    workspaceId: string,
    filter: CanonicalFilter,
    targetStage: string,
    hash: string,
  ): Promise<TryCreate> {
    const client = await this.pool.connect();
    let broken = false;
    try {
      await client.query('BEGIN');
      // SET LOCAL takes no bind parameters; the value is a validated integer from config.
      // Bounds the snapshot so a pathological filter cannot hold a connection indefinitely.
      await client.query(`SET LOCAL statement_timeout = ${this.cfg.SNAPSHOT_STATEMENT_TIMEOUT_MS}`);

      const id = randomUUID();
      // 1. Claim the dedupe slot. No conflict target: any unique violation (uq_active_request) → no row.
      //    If an identical active job is mid-creation in another transaction, this waits for it to
      //    commit or roll back; we then either see a conflict or proceed on our own.
      const ins = await client.query<JobRow>(
        `INSERT INTO bulk_jobs (id, workspace_id, request_hash, filters, target_stage, status)
         VALUES ($1, $2, $3, $4::jsonb, $5, 'queued')
         ON CONFLICT DO NOTHING
         RETURNING id`,
        [id, workspaceId, hash, JSON.stringify(filter), targetStage],
      );
      if (ins.rowCount === 0) {
        await client.query('ROLLBACK');
        return { kind: 'conflict' };
      }

      // 2. Snapshot in ONE statement: a single consistent read of the matching set; nothing streams
      //    through Node and no row locks are taken on opportunities. Rows already in the target stage
      //    are excluded. LIMIT cap+1 detects "too broad" without counting the whole match.
      const where = buildFilterSql(filter, 6);
      const snap = await client.query(
        `INSERT INTO bulk_job_items (job_id, opportunity_id, from_stage, expected_version)
         SELECT $1, o.id, o.stage, o.version
         FROM opportunities o
         WHERE o.workspace_id = $2
           AND o.stage <> $3
           ${where.sql}
         LIMIT $4::int + $5::int`,
        [id, workspaceId, targetStage, this.cfg.MAX_BULK_SIZE, 1, ...where.params],
      );
      const total = snap.rowCount ?? 0;
      if (total > this.cfg.MAX_BULK_SIZE) {
        // Nothing is left behind: the job row and the partial snapshot roll back together.
        await client.query('ROLLBACK');
        return { kind: 'tooBroad' };
      }

      // 3. Finalise. An empty snapshot is born completed (nothing for a worker to do).
      const fin = await client.query<JobRow>(
        `UPDATE bulk_jobs
         SET total_count  = $2,
             status       = CASE WHEN $2 = 0 THEN 'completed' ELSE 'queued' END,
             completed_at = CASE WHEN $2 = 0 THEN now() ELSE NULL END
         WHERE id = $1
         RETURNING id, status, total_count, created_at`,
        [id, total],
      );
      await client.query('COMMIT');
      return { kind: 'created', result: toResult(fin.rows[0], false) };
    } catch (e) {
      try {
        await client.query('ROLLBACK');
      } catch {
        broken = true;
      }
      throw e;
    } finally {
      client.release(broken);
    }
  }
}
