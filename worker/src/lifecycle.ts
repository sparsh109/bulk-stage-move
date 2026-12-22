import type { Logger } from '@bulk/shared';

export interface WorkerLifecycleDeps {
  runner: { run(signal: AbortSignal): Promise<void> };
  pool: { end(): Promise<void> };
  logger: Logger;
  config: { SHUTDOWN_TIMEOUT_MS: number };
  /** Called once with the exit code at the end of shutdown (process.exit in production). */
  exit: (code: number) => void;
}

export interface ShutdownRequest {
  reason: string;
  /** Triggered by an unhandled error: exit 1 even if the drain is clean. */
  fatal?: boolean;
}

/**
 * Graceful shutdown of the worker (spec §8.2, BullMQ spec §2.5):
 *  1. abort the runner's signal → the BullMQ consumer stops taking messages (worker.close());
 *  2. a busy processor finishes its CURRENT transaction, releases its lease (fenced) and re-queues its message
 *     so another worker continues at once; the consumer closes its Redis connection;
 *  3. wait for the consumer or SHUTDOWN_TIMEOUT_MS — on timeout exit 1 without waiting for the pool (a slot
 *     still holds a client); its lease expires and the job is re-claimed, which is still safe;
 *  4. end the pool and exit 0.
 */
export class WorkerLifecycle {
  private readonly controller = new AbortController();
  private running: Promise<void> = Promise.resolve();
  private shutdownPromise: Promise<void> | undefined;

  constructor(private readonly deps: WorkerLifecycleDeps) {}

  start(): void {
    this.running = this.deps.runner.run(this.controller.signal);
  }

  /** Idempotent: a repeated signal returns the shutdown already in progress. */
  shutdown(request: ShutdownRequest): Promise<void> {
    this.shutdownPromise ??= this.run(request);
    return this.shutdownPromise;
  }

  private async run({ reason, fatal = false }: ShutdownRequest): Promise<void> {
    const { logger, pool, config, exit } = this.deps;
    logger.info({ reason }, 'shutdown_started');
    this.controller.abort();

    let timer: NodeJS.Timeout | undefined;
    const timedOut = new Promise<'timeout'>(
      (r) => (timer = setTimeout(() => r('timeout'), config.SHUTDOWN_TIMEOUT_MS)),
    );
    const outcome = await Promise.race([this.running.then(() => 'drained' as const), timedOut]);
    clearTimeout(timer);

    let code = fatal ? 1 : 0;
    if (outcome === 'timeout') {
      logger.error(
        { timeoutMs: config.SHUTDOWN_TIMEOUT_MS },
        'slots did not finish in time; leases will expire',
      );
      code = 1;
    } else {
      try {
        await pool.end();
        logger.info('pool_closed');
      } catch (err) {
        logger.error({ err }, 'pool close failed');
      }
    }
    logger.info({ code }, 'exit');
    logger.flush();
    exit(code);
  }
}
