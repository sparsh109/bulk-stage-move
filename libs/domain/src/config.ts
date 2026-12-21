import * as dotenv from 'dotenv';

dotenv.config({ quiet: true } as dotenv.DotenvConfigOptions);

/** DI token for the typed config object. */
export const APP_CONFIG = Symbol('APP_CONFIG');

export interface AppConfig {
  DATABASE_URL: string;
  PORT: number;
  API_DB_POOL_MAX: number;
  MAX_BULK_SIZE: number;
  SNAPSHOT_STATEMENT_TIMEOUT_MS: number;
  WORKER_CONCURRENCY: number;
  WORKER_DB_POOL_MAX: number;
  POLL_INTERVAL_MS: number;
  BATCH_SIZE: number;
  BATCH_PAUSE_MS: number;
  LEASE_SECONDS: number;
  MAX_ATTEMPTS: number;
  BATCH_LOCK_TIMEOUT_MS: number;
  BATCH_STATEMENT_TIMEOUT_MS: number;
  BATCH_MAX_TRANSIENT_RETRIES: number;
  /** Test only: SIGKILL the worker mid-transaction of batch N+1. */
  CRASH_AFTER_BATCHES?: number;
}

type Env = Record<string, string | undefined>;

/** Strict non-negative integer parse: these values are interpolated into SET LOCAL statements. */
function int(env: Env, key: string, def: number, min = 0): number {
  const raw = env[key];
  if (raw === undefined || raw === '') return def;
  if (!/^\d+$/.test(raw.trim())) throw new Error(`${key} must be a non-negative integer, got "${raw}"`);
  const n = Number(raw.trim());
  if (n < min) throw new Error(`${key} must be >= ${min}, got ${n}`);
  return n;
}

export function loadConfig(env: Env = process.env): AppConfig {
  const workerConcurrency = int(env, 'WORKER_CONCURRENCY', 4, 1);
  const cfg: AppConfig = {
    DATABASE_URL: env.DATABASE_URL || 'postgres://postgres:postgres@localhost:5432/bulk',
    PORT: int(env, 'PORT', 3000, 1),
    API_DB_POOL_MAX: int(env, 'API_DB_POOL_MAX', 20, 1),
    MAX_BULK_SIZE: int(env, 'MAX_BULK_SIZE', 50000, 1),
    SNAPSHOT_STATEMENT_TIMEOUT_MS: int(env, 'SNAPSHOT_STATEMENT_TIMEOUT_MS', 15000, 1),
    WORKER_CONCURRENCY: workerConcurrency,
    WORKER_DB_POOL_MAX: int(env, 'WORKER_DB_POOL_MAX', workerConcurrency + 1, 1),
    POLL_INTERVAL_MS: int(env, 'POLL_INTERVAL_MS', 1000, 1),
    BATCH_SIZE: int(env, 'BATCH_SIZE', 500, 1),
    BATCH_PAUSE_MS: int(env, 'BATCH_PAUSE_MS', 50),
    LEASE_SECONDS: int(env, 'LEASE_SECONDS', 30, 1),
    MAX_ATTEMPTS: int(env, 'MAX_ATTEMPTS', 5, 1),
    BATCH_LOCK_TIMEOUT_MS: int(env, 'BATCH_LOCK_TIMEOUT_MS', 2000, 1),
    BATCH_STATEMENT_TIMEOUT_MS: int(env, 'BATCH_STATEMENT_TIMEOUT_MS', 10000, 1),
    BATCH_MAX_TRANSIENT_RETRIES: int(env, 'BATCH_MAX_TRANSIENT_RETRIES', 10),
    CRASH_AFTER_BATCHES:
      env.CRASH_AFTER_BATCHES === undefined || env.CRASH_AFTER_BATCHES === ''
        ? undefined
        : int(env, 'CRASH_AFTER_BATCHES', 0),
  };
  // A batch statement must never outlive the lease, or a slow batch could still be writing after
  // another worker legitimately re-claimed the job.
  if (cfg.BATCH_STATEMENT_TIMEOUT_MS >= cfg.LEASE_SECONDS * 1000) {
    throw new Error(
      `BATCH_STATEMENT_TIMEOUT_MS (${cfg.BATCH_STATEMENT_TIMEOUT_MS}) must be < lease (LEASE_SECONDS*1000 = ${
        cfg.LEASE_SECONDS * 1000
      })`,
    );
  }
  return cfg;
}
