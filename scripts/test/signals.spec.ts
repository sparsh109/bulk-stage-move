/**
 * Proves §8.3: a seed interrupted by SIGTERM rolls back cleanly. The whole seed (truncate + inserts) is one
 * transaction, so the database keeps exactly what it had before; the process logs the abort and exits 143.
 */
import {
  closeTestPool,
  createWorkspace,
  insertOpportunities,
  resetDb,
  TEST_DATABASE_URL,
  testPool,
  waitFor,
} from '@bulk/shared/fixtures';
import { spawn } from 'node:child_process';
import * as path from 'node:path';

const ROOT = path.resolve(__dirname, '../..');

beforeEach(resetDb);
afterAll(closeTestPool);

function spawnScript(script: string, args: string[]) {
  const child = spawn(process.execPath, ['--import', 'tsx', script, ...args], {
    cwd: ROOT,
    env: {
      ...process.env,
      DATABASE_URL: TEST_DATABASE_URL,
      TSX_TSCONFIG_PATH: path.join(ROOT, 'tsconfig.json'),
      LOG_LEVEL: 'info',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let out = '';
  child.stdout.on('data', (d) => (out += d));
  child.stderr.on('data', (d) => (out += d));
  const exited = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((r) =>
    child.on('exit', (code, signal) => r({ code, signal })),
  );
  return { child, output: () => out, exited };
}

const counts = async () =>
  (
    await testPool().query<{ ws: number; opps: number }>(
      `SELECT (SELECT count(*)::int FROM workspaces) AS ws, (SELECT count(*)::int FROM opportunities) AS opps`,
    )
  ).rows[0];

it('seed: SIGTERM mid-run → rollback, nothing changed, exit 143 with a log line', async () => {
  const ws = await createWorkspace('pre-existing');
  await insertOpportunities(ws, 7);
  const before = await counts();

  const s = spawnScript('scripts/src/seed.ts', ['--profile=full', '--reset']);
  // Wait until the seed transaction is doing work (the 500K-row large workspace takes seconds).
  await waitFor(
    async () =>
      (
        await testPool().query(
          `SELECT 1 FROM pg_stat_activity WHERE application_name = 'seed' AND state = 'active'`,
        )
      ).rowCount === 1,
    20000,
    20,
  );
  s.child.kill('SIGTERM');
  expect(await s.exited).toEqual({ code: 143, signal: null });
  expect(s.output()).toMatch(/"msg":"aborted; rolled back"/);
  expect(await counts()).toEqual(before);
  await waitFor(
    async () =>
      (await testPool().query(`SELECT 1 FROM pg_stat_activity WHERE application_name = 'seed'`)).rowCount ===
      0,
    5000,
  );
});
