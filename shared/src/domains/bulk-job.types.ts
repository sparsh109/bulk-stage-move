export const BULK_JOB_STATUSES = ['queued', 'processing', 'completed', 'failed'] as const;
export type BulkJobStatus = (typeof BULK_JOB_STATUSES)[number];

export const BULK_ITEM_STATUSES = ['pending', 'moved', 'skipped_conflict'] as const;
export type BulkItemStatus = (typeof BULK_ITEM_STATUSES)[number];

/** Normalised bulk filter: stored in bulk_jobs.filters and hashed. All values are strings. */
export interface CanonicalFilter {
  stage?: string;
  ownerId?: string;
  status?: string;
  valueMin?: string;
  valueMax?: string;
  createdFrom?: string;
  createdTo?: string;
}

/** bulk_jobs row. */
export interface BulkJobRow {
  id: string;
  workspace_id: string;
  request_hash: string;
  filters: CanonicalFilter;
  target_stage: string;
  status: BulkJobStatus;
  total_count: number;
  moved_count: number;
  skipped_count: number;
  locked_until: Date | null;
  attempt_count: number;
  error: string | null;
  created_at: Date;
  started_at: Date | null;
  last_progress_at: Date | null;
  completed_at: Date | null;
  /** Rows created after this instant are never snapshotted (= created_at). */
  snapshot_cutoff: Date | null;
  /** Last opportunity id scanned by the snapshot phase (keyset cursor); null before the first chunk. */
  snapshot_cursor: string | null;
  snapshot_done: boolean;
  /** Bounded count of matching rows seen at submit; the job size shown until the snapshot is done. */
  matched_at_submit: number | null;
}

/** A job row read for the progress endpoint, with DB time and the job blocking it (if any). */
export interface BulkJobProgressRow extends BulkJobRow {
  db_now: Date;
  blocked_by: string | null;
}

/** Minimal job summary returned by submit. */
export interface BulkJobSummaryRow {
  id: string;
  status: BulkJobStatus;
  total_count: number;
  created_at: Date;
  snapshot_done: boolean;
  matched_at_submit: number | null;
}

/** What the snapshot phase reads (under the fence) at the start of each chunk. */
export interface SnapshotState {
  workspace_id: string;
  target_stage: string;
  filters: CanonicalFilter;
  snapshot_cutoff: Date;
  snapshot_cursor: string | null;
  snapshot_done: boolean;
  total_count: number;
}

/** One opportunity read by a snapshot chunk: becomes a bulk_job_items row. */
export interface SnapshotCandidate {
  id: string;
  stage: string;
  version: number;
}

/** A job claimed by a worker. `token` = attempt_count at claim time (the fencing token). */
export interface ClaimedJob {
  id: string;
  workspaceId: string;
  targetStage: string;
  token: number;
}

/** One pending snapshot item. */
export interface BulkJobItemRow {
  opportunity_id: string;
  from_stage: string;
  expected_version: number;
}
