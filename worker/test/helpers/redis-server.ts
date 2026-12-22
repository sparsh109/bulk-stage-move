import { ChildProcess, spawn } from 'node:child_process';
import * as fs from 'node:fs';
import * as net from 'node:net';
import * as os from 'node:os';
import * as path from 'node:path';
import { Redis } from 'ioredis';

/**
 * A throwaway redis-server owned by one test (own port, own data dir, AOF on like the compose Redis), so a test
 * can stop and restart Redis without touching the shared development/test Redis.
 * Needs the redis-server binary (REDIS_SERVER_BIN, default from PATH). If it is missing the test FAILS with
 * this message — it is never skipped.
 */
export interface TestRedisServer {
  url: string;
  stop(): Promise<void>;
  /** Stops the server, keeps it down for `downMs`, starts it again on the same port and data dir. */
  restart(downMs?: number): Promise<void>;
}

const BIN = process.env.REDIS_SERVER_BIN ?? 'redis-server';

async function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.once('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const port = (srv.address() as net.AddressInfo).port;
      srv.close(() => resolve(port));
    });
  });
}

async function waitForPing(url: string, timeoutMs = 10000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const r = new Redis(url, { lazyConnect: true, maxRetriesPerRequest: 0, retryStrategy: () => null });
    try {
      await r.connect();
      if ((await r.ping()) === 'PONG') return;
    } catch {
      /* not up yet */
    } finally {
      r.disconnect();
    }
    if (Date.now() > deadline) throw new Error(`redis-server at ${url} did not answer PING`);
    await new Promise((res) => setTimeout(res, 50));
  }
}

export async function startRedisServer(): Promise<TestRedisServer> {
  const port = await freePort();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bulk-redis-'));
  const url = `redis://127.0.0.1:${port}/0`;
  let child: ChildProcess | undefined;

  const start = async () => {
    const c = spawn(
      BIN,
      ['--port', String(port), '--bind', '127.0.0.1', '--dir', dir, '--appendonly', 'yes', '--save', ''],
      { stdio: 'ignore' },
    );
    await new Promise<void>((resolve, reject) => {
      c.once('spawn', () => resolve());
      c.once('error', (err) =>
        reject(
          new Error(
            `cannot start ${BIN} (${err.message}). Install Redis (macOS: brew install redis; Alpine: apk add redis) ` +
              'or set REDIS_SERVER_BIN.',
          ),
        ),
      );
    });
    child = c;
    await waitForPing(url);
  };
  const stop = async () => {
    const c = child;
    child = undefined;
    if (!c || c.exitCode !== null) return;
    const exited = new Promise((r) => c.once('exit', r));
    c.kill('SIGTERM'); // redis-server flushes the AOF on SIGTERM
    await exited;
  };

  await start();
  return {
    url,
    stop: async () => {
      await stop();
      fs.rmSync(dir, { recursive: true, force: true });
    },
    restart: async (downMs = 0) => {
      await stop();
      if (downMs > 0) await new Promise((r) => setTimeout(r, downMs));
      await start();
    },
  };
}
