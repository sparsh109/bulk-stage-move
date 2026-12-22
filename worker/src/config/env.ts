import * as dotenv from 'dotenv';
import * as path from 'node:path';
import { z } from 'zod';

// The only place this package reads process.env. Loads the repo-root .env when present (local dev).
dotenv.config({ path: path.resolve(__dirname, '../../../.env'), quiet: true } as dotenv.DotenvConfigOptions);

/**
 * Strict integer: digits only. Timeouts are interpolated into SET LOCAL statements (which take no bind
 * parameters), so "12abc" or "1.5" must fail at boot rather than reach SQL.
 */
const int = (def: number, min: number) =>
  z
    .string()
    .regex(/^\d+$/, 'must be an integer')
    .default(String(def))
    .transform(Number)
    .pipe(z.number().int().min(min));
const optionalInt = z
  .string()
  .regex(/^\d+$/, 'must be an integer')
  .transform(Number)
  .optional()
  .or(z.literal('').transform(() => undefined));

// Redis for BullMQ dispatch. The prefix becomes the first segment of every BullMQ key, so ':' (the separator)
// is rejected: it could make two prefixes share keys.
const redisUrl = z
  .string()
  .regex(/^rediss?:\/\//, 'must start with redis:// or rediss://')
  .default('redis://localhost:6379');
const bullPrefix = z
  .string()
  .regex(/^[A-Za-z0-9_-]+$/, 'only letters, digits, - and _')
  .default('bulk');

const schema = z
  .object({
    DATABASE_URL: z.string().min(1).default('postgres://postgres:postgres@localhost:5432/bulk'),
    WORKER_CONCURRENCY: int(4, 1),
    WORKER_DB_POOL_MAX: optionalInt,
    POLL_INTERVAL_MS: int(1000, 1),
    BATCH_SIZE: int(500, 1),
    BATCH_PAUSE_MS: int(50, 0),
    LEASE_SECONDS: int(30, 1),
    MAX_ATTEMPTS: int(5, 1),
    BATCH_LOCK_TIMEOUT_MS: int(2000, 1),
    BATCH_STATEMENT_TIMEOUT_MS: int(10000, 1),
    BATCH_MAX_TRANSIENT_RETRIES: int(10, 0),
    SHUTDOWN_TIMEOUT_MS: int(25000, 1),
    REDIS_URL: redisUrl,
    BULL_PREFIX: bullPrefix,
    /** Upper bound on one sweep dispatch (Redis slow or down: that job is retried next round). */
    DISPATCH_TIMEOUT_MS: int(1000, 1),
    /** BullMQ lock on an active message; renewed every half period while the processor runs. */
    BULLMQ_LOCK_MS: int(30000, 1),
    /** How often BullMQ looks for messages whose lock expired (a dead worker) and redelivers them. */
    BULLMQ_STALLED_INTERVAL_MS: int(15000, 1),
    /** High on purpose: the real retry cap is the DB attempt_count (MAX_ATTEMPTS). */
    BULLMQ_MAX_STALLED: int(10, 0),
    /** Re-check delay for a job blocked by another running job of its workspace. */
    BLOCKED_RETRY_DELAY_MS: int(5000, 1),
    /** Re-check delay for a redelivered job whose previous owner's DB lease is still live. */
    LEASE_RECHECK_DELAY_MS: int(5000, 1),
    /** Leader sweep period: re-dispatches what Postgres says is claimable (lost dispatches, Redis data loss). */
    SWEEP_INTERVAL_MS: int(30000, 1),
    SWEEP_LIMIT: int(500, 1),
    /** Opportunities read per snapshot chunk (one transaction each). */
    SNAPSHOT_CHUNK_SIZE: int(2000, 1),
    /** The snapshot never grows past this, even if rows moved into the filter after submit. */
    MAX_BULK_SIZE: int(50000, 1),
    /** Test only: SIGKILL the worker mid-transaction of batch N+1. */
    CRASH_AFTER_BATCHES: optionalInt,
    /** Test only: SIGKILL the worker mid-transaction of snapshot chunk N+1. */
    CRASH_DURING_SNAPSHOT_AFTER_CHUNKS: optionalInt,
    LOG_LEVEL: z.enum(['fatal', 'error', 'warn', 'info', 'debug', 'trace', 'silent']).default('info'),
    LOG_PRETTY: z
      .enum(['true', 'false'])
      .default('false')
      .transform((v) => v === 'true'),
  })
  .transform((c) => ({
    ...c,
    // Separate, small pool (slots + 1): bulk work can never starve the API's connections.
    WORKER_DB_POOL_MAX: c.WORKER_DB_POOL_MAX ?? c.WORKER_CONCURRENCY + 1,
  }))
  // A batch statement must never outlive the lease, or a slow batch could still be writing after another
  // worker legitimately re-claimed the job.
  .refine((c) => c.BATCH_STATEMENT_TIMEOUT_MS < c.LEASE_SECONDS * 1000, {
    path: ['BATCH_STATEMENT_TIMEOUT_MS'],
    message: 'must be < lease (LEASE_SECONDS * 1000)',
  });

export type WorkerConfig = z.infer<typeof schema>;

/** Validated config; throws (fail fast) naming every invalid variable. */
export function loadWorkerConfig(env: NodeJS.ProcessEnv = process.env): WorkerConfig {
  const r = schema.safeParse(env);
  if (!r.success) {
    const issues = r.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; ');
    throw new Error(`Invalid worker configuration: ${issues}`);
  }
  return r.data;
}
