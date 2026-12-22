import type { Logger } from '@bulk/shared';
import type { Response } from 'express';
import type { ShutdownState } from './middlewares/shutdown.middleware';

/** The parts of http.Server the lifecycle uses (a fake in unit tests). */
export interface ServerLike {
  close(cb?: (err?: Error) => void): unknown;
  closeIdleConnections(): void;
  closeAllConnections(): void;
}

export interface ApiLifecycleDeps {
  logger: Logger;
  pool: { end(): Promise<void> };
  config: { SHUTDOWN_TIMEOUT_MS: number };
  /** Called once with the exit code at the end of shutdown (process.exit in production). */
  exit: (code: number) => void;
  /** Closes the dispatch queue's Redis connection (after the drain: in-flight submits may still dispatch). */
  closeQueue?: () => Promise<void>;
}

export interface ShutdownRequest {
  reason: string;
  /** Triggered by an unhandled error: exit 1 even if the drain is clean. */
  fatal?: boolean;
}

/**
 * Graceful shutdown of the API (spec §8.1):
 *  1. flag set → every NEW request gets 503 (shutdown.middleware, first in the chain) and /readyz turns 503, so a load
 *     balancer stops routing here;
 *  2. the listener closes (new TCP connections are refused by the OS) and idle keep-alive sockets close;
 *  3. requests already in flight complete normally; we wait until none is left or SHUTDOWN_TIMEOUT_MS;
 *  4. on timeout every connection is destroyed (exit 1);
 *  5. the dispatch queue is closed (only now: a submit still in flight dispatches after its commit);
 *  6. the pool is ended and the exit code requested.
 */
export class ApiLifecycle implements ShutdownState {
  private shuttingDown = false;
  private inFlight = 0;
  private drainedWaiters: Array<() => void> = [];
  private server: ServerLike | undefined;
  private shutdownPromise: Promise<void> | undefined;

  constructor(private readonly deps: ApiLifecycleDeps) {}

  attach(server: ServerLike): void {
    this.server = server;
  }

  isReady(): boolean {
    return !this.shuttingDown;
  }

  isShuttingDown(): boolean {
    return this.shuttingDown;
  }

  track(res: Response): void {
    this.inFlight++;
    let done = false;
    const finished = () => {
      if (done) return; // 'finish' and 'close' can both fire
      done = true;
      this.inFlight--;
      if (this.inFlight === 0) this.drainedWaiters.splice(0).forEach((w) => w());
    };
    res.once('finish', finished);
    res.once('close', finished);
  }

  /** Idempotent: a repeated signal returns the shutdown already in progress. */
  shutdown(request: ShutdownRequest): Promise<void> {
    this.shutdownPromise ??= this.run(request);
    return this.shutdownPromise;
  }

  private async run({ reason, fatal = false }: ShutdownRequest): Promise<void> {
    const { logger, pool, config, exit, closeQueue } = this.deps;
    this.shuttingDown = true;
    logger.info({ reason, inFlight: this.inFlight }, 'shutdown_started');

    this.server?.close();
    this.server?.closeIdleConnections();

    const drained = await this.waitForDrain(config.SHUTDOWN_TIMEOUT_MS);
    if (drained) {
      logger.info('drained');
      this.server?.closeIdleConnections(); // sockets whose last response just finished
    } else {
      logger.error(
        { inFlight: this.inFlight, timeoutMs: config.SHUTDOWN_TIMEOUT_MS },
        'drain timed out; closing all connections',
      );
      this.server?.closeAllConnections();
    }

    if (closeQueue) {
      try {
        await closeQueue();
        logger.info('queue_closed');
      } catch (err) {
        // Not fatal: nothing is lost (jobs live in Postgres), the connection dies with the process anyway.
        logger.error({ err }, 'queue close failed');
      }
    }
    try {
      await pool.end();
      logger.info('pool_closed');
    } catch (err) {
      logger.error({ err }, 'pool close failed');
    }
    const code = drained && !fatal ? 0 : 1;
    logger.info({ code }, 'exit');
    logger.flush();
    exit(code);
  }

  private waitForDrain(timeoutMs: number): Promise<boolean> {
    if (this.inFlight === 0) return Promise.resolve(true);
    return new Promise((resolve) => {
      const timer = setTimeout(() => resolve(false), timeoutMs);
      this.drainedWaiters.push(() => {
        clearTimeout(timer);
        resolve(true);
      });
    });
  }
}
