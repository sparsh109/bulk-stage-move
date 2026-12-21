import type { CanonicalFilter } from '../domains/bulk-job.types';

/**
 * Canonical filter → extra WHERE predicates on alias `o`, using NUMBERED PARAMETERS ONLY
 * (values are never interpolated). `firstParam` is the next free $n in the enclosing statement.
 * Returns e.g. { sql: ' AND o.stage = $5 AND o.value >= $6::numeric', params: ['qualified', '100.00'] }.
 */
export function buildFilterSql(f: CanonicalFilter, firstParam: number): { sql: string; params: unknown[] } {
  const parts: string[] = [];
  const params: unknown[] = [];
  const add = (predicate: (p: string) => string, value: unknown) => {
    params.push(value);
    parts.push(predicate(`$${firstParam + params.length - 1}`));
  };
  if (f.stage !== undefined) add((p) => `o.stage = ${p}`, f.stage);
  if (f.ownerId !== undefined) add((p) => `o.owner_id = ${p}::uuid`, f.ownerId);
  if (f.status !== undefined) add((p) => `o.status = ${p}`, f.status);
  if (f.valueMin !== undefined) add((p) => `o.value >= ${p}::numeric`, f.valueMin); // inclusive
  if (f.valueMax !== undefined) add((p) => `o.value <= ${p}::numeric`, f.valueMax); // inclusive
  if (f.createdFrom !== undefined) add((p) => `o.created_at >= ${p}::timestamptz`, f.createdFrom); // inclusive
  if (f.createdTo !== undefined) add((p) => `o.created_at < ${p}::timestamptz`, f.createdTo); // exclusive
  return { sql: parts.map((p) => ` AND ${p}`).join(''), params };
}
