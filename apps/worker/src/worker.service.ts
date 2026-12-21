import { BeforeApplicationShutdown, Inject, Injectable, OnApplicationBootstrap } from '@nestjs/common';
import { Pool } from 'pg';
import { PG_POOL } from '@app/db/pool';
import { APP_CONFIG, AppConfig } from '@app/domain/config';
import { createCrashHook } from './crash-hook';
import { claimJob } from './job-claimer';
import { processJob } from './job-runner';
import { Sleeper } from './sleep';

const log = (line: Record<string, unknown>) => console.log(JSON.stringify(line));

/**
 * Runs WORKER_CONCURRENCY independent slot loops. Global concurrency cap = replicas × slots.
 * Explicit @Inject tokens everywhere: the worker also runs under tsx (no decorator metadata).
 */
@Injectable()
export class WorkerService implements OnApplicationBootstrap, BeforeApplicationShutdown {
  private stopping = false;
  private loops: Promise<void>[] = [];
  private readonly sleeper = new Sleeper();
  private readonly crashHook: (() => void) | undefined;

  constructor(
    @Inject(PG_POOL) private readonly pool: Pool,
    @Inject(APP_CONFIG) private readonly cfg: AppConfig,
  ) {
    this.crashHook = createCrashHook(cfg);
  }

  onApplicationBootstrap(): void {
    log({ msg: 'worker started', slots: this.cfg.WORKER_CONCURRENCY, batchSize: this.cfg.BATCH_SIZE });
    for (let slot = 0; slot < this.cfg.WORKER_CONCURRENCY; slot++) this.loops.push(this.slotLoop(slot));
  }

  /** SIGTERM: each slot finishes its current batch, releases its lease, and exits. */
  async beforeApplicationShutdown(signal?: string): Promise<void> {
    log({ msg: 'worker stopping', signal });
    this.stopping = true;
    this.sleeper.wakeAll();
    await Promise.all(this.loops);
    log({ msg: 'worker stopped' });
  }

  private async slotLoop(slot: number): Promise<void> {
    const isStopping = () => this.stopping;
    while (!this.stopping) {
      try {
        const job = await claimJob(this.pool, this.cfg); // null if nothing claimable
        if (job) {
          log({ msg: 'claimed job', slot, jobId: job.id, token: job.token });
          await processJob(this.pool, job, this.cfg, isStopping, {
            hooks: { beforeCommit: this.crashHook },
            sleep: (ms) => this.sleeper.sleep(ms),
          });
          continue;
        }
      } catch (e) {
        // e.g. DB unreachable: keep the slot alive and try again after the poll interval.
        log({ msg: 'slot error', slot, error: (e as Error).message });
      }
      await this.sleeper.sleep(this.cfg.POLL_INTERVAL_MS); // interruptible by shutdown
    }
  }
}
