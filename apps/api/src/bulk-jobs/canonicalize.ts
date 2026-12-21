import { createHash } from 'node:crypto';
import { normalizeMoney } from '@app/domain/money';

/** Filter as received (already validated by the DTO). */
export interface BulkFilterInput {
  stage?: string;
  ownerId?: string;
  status?: string;
  valueMin?: string | number;
  valueMax?: string | number;
  createdFrom?: string;
  createdTo?: string;
}

/** Normalised filter: stored in bulk_jobs.filters and hashed. All values are strings. */
export interface CanonicalFilter {
  stage?: string;
  ownerId?: string;
  status?: string;
  valueMin?: string;
  valueMax?: string;
  createdFrom?: string;
  createdTo?: string;
}

function money(v: string | number): string {
  const m = normalizeMoney(v);
  if (m === null) throw new Error(`invalid amount: ${v}`); // DTO validation makes this unreachable
  return m;
}

/**
 * Two requests that mean the same operation must canonicalise identically. Keys are emitted in a
 * FIXED order (object insertion order) and only when present, so JSON.stringify is deterministic.
 */
export function canonicalizeFilter(f: BulkFilterInput): CanonicalFilter {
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
export function requestHash(workspaceId: string, filter: CanonicalFilter, targetStage: string): string {
  const payload = { v: 1, workspaceId: workspaceId.toLowerCase(), filter, targetStage };
  return createHash('sha256').update(JSON.stringify(payload)).digest('hex');
}
