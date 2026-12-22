import * as dotenv from 'dotenv';
import * as path from 'node:path';
import { z } from 'zod';

// The only place this package reads process.env. Loads the repo-root .env when present (local dev).
dotenv.config({ path: path.resolve(__dirname, '../../../.env'), quiet: true } as dotenv.DotenvConfigOptions);

/**
 * Strict integer: digits only. Some of these values are interpolated into SET LOCAL statements (which take
 * no bind parameters), so "12abc" or "1.5" must fail at boot rather than reach SQL.
 */
const int = (def: number, min: number) =>
  z
    .string()
    .regex(/^\d+$/, 'must be an integer')
    .default(String(def))
    .transform(Number)
    .pipe(z.number().int().min(min));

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

const schema = z.object({
  DATABASE_URL: z.string().min(1).default('postgres://postgres:postgres@localhost:5432/bulk'),
  PORT: int(3000, 1),
  API_DB_POOL_MAX: int(20, 1),
  MAX_BULK_SIZE: int(50000, 1),
  SNAPSHOT_COUNT_TIMEOUT_MS: int(15000, 1),
  SHUTDOWN_TIMEOUT_MS: int(25000, 1),
  REDIS_URL: redisUrl,
  BULL_PREFIX: bullPrefix,
  /** Upper bound on the post-commit dispatch; on timeout the API still answers 202 (the sweep catches up). */
  DISPATCH_TIMEOUT_MS: int(1000, 1),
  LOG_LEVEL: z.enum(['fatal', 'error', 'warn', 'info', 'debug', 'trace', 'silent']).default('info'),
  LOG_PRETTY: z
    .enum(['true', 'false'])
    .default('false')
    .transform((v) => v === 'true'),
});

export type ApiConfig = z.infer<typeof schema>;

/** Validated config; throws (fail fast) naming every invalid variable. */
export function loadApiConfig(env: NodeJS.ProcessEnv = process.env): ApiConfig {
  const r = schema.safeParse(env);
  if (!r.success) {
    const issues = r.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; ');
    throw new Error(`Invalid api configuration: ${issues}`);
  }
  return r.data;
}
