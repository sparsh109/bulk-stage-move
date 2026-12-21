import { TEST_DATABASE_URL } from '@bulk/shared/fixtures';
import { ChildProcess, spawn } from 'node:child_process';
import * as path from 'node:path';

const ROOT = path.resolve(__dirname, '../../..');

export interface SpawnedWorker {
  child: ChildProcess;
  output: () => string;
  exited: Promise<{ code: number | null; signal: NodeJS.Signals | null }>;
}

/** Starts the REAL worker entrypoint (worker/src/bootstrap.ts) as a child process on the test DB. */
export function spawnWorker(env: Record<string, string>): SpawnedWorker {
  // `node --import tsx` (not the tsx CLI wrapper) so signals and exit status are the worker's own.
  const child = spawn(process.execPath, ['--import', 'tsx', 'worker/src/bootstrap.ts'], {
    cwd: ROOT,
    env: {
      ...process.env,
      DATABASE_URL: TEST_DATABASE_URL,
      TSX_TSCONFIG_PATH: path.join(ROOT, 'tsconfig.json'),
      LOG_LEVEL: 'info',
      WORKER_CONCURRENCY: '1',
      BATCH_SIZE: '100',
      BATCH_PAUSE_MS: '0',
      LEASE_SECONDS: '2',
      BATCH_STATEMENT_TIMEOUT_MS: '1500',
      BATCH_LOCK_TIMEOUT_MS: '500',
      POLL_INTERVAL_MS: '50',
      ...env,
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let out = '';
  child.stdout?.on('data', (d) => (out += d));
  child.stderr?.on('data', (d) => (out += d));
  const exited = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve) =>
    child.on('exit', (code, signal) => resolve({ code, signal })),
  );
  return { child, output: () => out, exited };
}
