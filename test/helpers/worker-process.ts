import { ChildProcess, spawn } from 'node:child_process';
import * as path from 'node:path';
import { TEST_DATABASE_URL } from './env';

const ROOT = path.resolve(__dirname, '../..');

export interface SpawnedWorker {
  child: ChildProcess;
  output: () => string;
  exited: Promise<{ code: number | null; signal: NodeJS.Signals | null }>;
}

/** Starts the REAL worker entrypoint (apps/worker/src/main.ts) as a child process on the test DB. */
export function spawnWorker(env: Record<string, string>): SpawnedWorker {
  // `node --import tsx` (not the tsx CLI wrapper) so signals and exit status are the worker's own.
  const child = spawn(process.execPath, ['--import', 'tsx', 'apps/worker/src/main.ts'], {
    cwd: ROOT,
    env: {
      ...process.env,
      DATABASE_URL: TEST_DATABASE_URL,
      TSX_TSCONFIG_PATH: path.join(ROOT, 'tsconfig.legacy.json'),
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

export async function waitFor(cond: () => Promise<boolean>, timeoutMs = 30000, everyMs = 50): Promise<void> {
  const end = Date.now() + timeoutMs;
  while (Date.now() < end) {
    if (await cond()) return;
    await new Promise((r) => setTimeout(r, everyMs));
  }
  throw new Error('waitFor: timed out');
}
