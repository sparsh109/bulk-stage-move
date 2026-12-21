-- Correctness proof for ONE bulk job. Every row must have ok = true.
--   psql "$DATABASE_URL" -v job_id=<uuid> -f scripts/verify-job.sql
-- Also executed by the test helper assertJobCorrect() (which binds :'job_id' as $1).
WITH p AS (SELECT :'job_id'::uuid AS job_id),
j AS (SELECT b.* FROM bulk_jobs b, p WHERE b.id = p.job_id),
items AS (SELECT i.* FROM bulk_job_items i, p WHERE i.job_id = p.job_id),
tr AS (SELECT t.* FROM opportunity_transitions t, p WHERE t.bulk_job_id = p.job_id),
tr_per_item AS (
  SELECT i.opportunity_id, i.status, i.from_stage,
         count(t.id) AS n,
         bool_and(t.from_stage = i.from_stage AND t.to_stage = (SELECT target_stage FROM j)) AS stages_ok
  FROM items i LEFT JOIN tr t ON t.opportunity_id = i.opportunity_id
  GROUP BY i.opportunity_id, i.status, i.from_stage
),
checks(ord, check_name, expected, actual) AS (
  VALUES
  (1,  'job exists and is completed',                 'completed', (SELECT coalesce(max(status), 'missing') FROM j)),
  (2,  'items not in a terminal state',               '0', (SELECT count(*)::text FROM items WHERE status = 'pending')),
  (3,  'total_count = number of snapshot items',      (SELECT total_count::text FROM j), (SELECT count(*)::text FROM items)),
  (4,  'moved_count + skipped_count = total_count',   (SELECT total_count::text FROM j), (SELECT (moved_count + skipped_count)::text FROM j)),
  (5,  'moved_count = items with status moved',       (SELECT moved_count::text FROM j), (SELECT count(*)::text FROM items WHERE status = 'moved')),
  (6,  'skipped_count = items skipped_conflict',      (SELECT skipped_count::text FROM j), (SELECT count(*)::text FROM items WHERE status = 'skipped_conflict')),
  (7,  'bulk transitions for job = moved_count',      (SELECT moved_count::text FROM j), (SELECT count(*)::text FROM tr)),
  (8,  'moved items without exactly 1 transition',    '0', (SELECT count(*)::text FROM tr_per_item WHERE status = 'moved' AND n <> 1)),
  (9,  'moved items with wrong from/to stage',        '0', (SELECT count(*)::text FROM tr_per_item WHERE status = 'moved' AND NOT stages_ok)),
  (10, 'skipped items with a transition',             '0', (SELECT count(*)::text FROM tr_per_item WHERE status = 'skipped_conflict' AND n > 0)),
  (11, 'transitions for opps outside the snapshot',   '0', (SELECT count(*)::text FROM tr t WHERE NOT EXISTS (SELECT 1 FROM items i WHERE i.opportunity_id = t.opportunity_id))),
  (12, 'duplicate (bulk_job_id, opportunity_id)',     '0', (SELECT (count(*) - count(DISTINCT opportunity_id))::text FROM tr))
)
SELECT check_name, expected, actual, (expected IS NOT DISTINCT FROM actual) AS ok
FROM checks ORDER BY ord;
