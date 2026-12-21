import * as fs from 'node:fs';
import * as path from 'node:path';
import { testPool } from './db';

// The exact same SQL that `psql -f scripts/verify-job.sql` runs, with :'job_id' bound as $1.
const VERIFY_SQL = fs
  .readFileSync(path.resolve(__dirname, '../../../scripts/verify-job.sql'), 'utf8')
  .replace(/:'job_id'/g, '$1');

interface CheckRow {
  check_name: string;
  expected: string;
  actual: string;
  ok: boolean;
}

/** Fails the test with every violated invariant listed, if any. */
export async function assertJobCorrect(jobId: string): Promise<void> {
  const r = await testPool().query<CheckRow>(VERIFY_SQL, [jobId]);
  const failed = r.rows.filter((x) => !x.ok);
  if (failed.length) {
    throw new Error(
      `job ${jobId} violates invariants:\n` +
        failed.map((f) => `  - ${f.check_name}: expected ${f.expected}, got ${f.actual}`).join('\n'),
    );
  }
}
