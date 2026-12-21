/**
 * Proves the WorkerLifecycle decisions without a database:
 *  - shutdown aborts the runner's signal, waits for the slots, ends the pool and requests exit 0;
 *  - slots that do not finish within SHUTDOWN_TIMEOUT_MS → exit 1 without waiting on the pool (a slot still
 *    holds a client; the lease expires on its own and the job is re-claimed — still safe);
 *  - shutdown is idempotent; a fatal trigger exits 1.
 */
import { createLogger } from '@bulk/shared';
import { WorkerLifecycle } from '../../src/lifecycle';

const logger = createLogger({ service: 'worker', level: 'silent' });

function setup(runner: { run(signal: AbortSignal): Promise<void> }, timeoutMs = 50) {
  const pool = { end: jest.fn().mockResolvedValue(undefined) };
  const exit = jest.fn();
  const lifecycle = new WorkerLifecycle({
    runner,
    pool,
    logger,
    config: { SHUTDOWN_TIMEOUT_MS: timeoutMs },
    exit,
  });
  return { pool, exit, lifecycle };
}

/** A runner whose slots exit as soon as the signal aborts. */
const cooperativeRunner = () => ({
  signal: undefined as AbortSignal | undefined,
  run(signal: AbortSignal) {
    this.signal = signal;
    return new Promise<void>((r) => signal.addEventListener('abort', () => r()));
  },
});

describe('WorkerLifecycle', () => {
  it('aborts the runner, waits for it, ends the pool, exit 0', async () => {
    const runner = cooperativeRunner();
    const { pool, exit, lifecycle } = setup(runner);
    lifecycle.start();
    expect(runner.signal?.aborted).toBe(false);
    await lifecycle.shutdown({ reason: 'SIGTERM' });
    expect(runner.signal?.aborted).toBe(true);
    expect(pool.end).toHaveBeenCalledTimes(1);
    expect(exit).toHaveBeenCalledWith(0);
  });

  it('slots that never finish → exit 1 after SHUTDOWN_TIMEOUT_MS, pool not awaited', async () => {
    const { pool, exit, lifecycle } = setup({ run: () => new Promise<void>(() => undefined) }, 50);
    lifecycle.start();
    await lifecycle.shutdown({ reason: 'SIGTERM' });
    expect(pool.end).not.toHaveBeenCalled();
    expect(exit).toHaveBeenCalledWith(1);
  });

  it('is idempotent and a fatal trigger exits 1', async () => {
    const { pool, exit, lifecycle } = setup(cooperativeRunner());
    lifecycle.start();
    await Promise.all([
      lifecycle.shutdown({ reason: 'uncaughtException', fatal: true }),
      lifecycle.shutdown({ reason: 'SIGTERM' }),
    ]);
    expect(pool.end).toHaveBeenCalledTimes(1);
    expect(exit).toHaveBeenCalledTimes(1);
    expect(exit).toHaveBeenCalledWith(1);
  });
});
