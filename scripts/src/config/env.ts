import * as dotenv from 'dotenv';
import * as path from 'node:path';
import { z } from 'zod';

// The only place this package reads process.env. Loads the repo-root .env when present (local dev).
dotenv.config({ path: path.resolve(__dirname, '../../../.env'), quiet: true } as dotenv.DotenvConfigOptions);

const schema = z.object({
  DATABASE_URL: z.string().min(1).default('postgres://postgres:postgres@localhost:5432/bulk'),
  LOG_LEVEL: z.enum(['fatal', 'error', 'warn', 'info', 'debug', 'trace', 'silent']).default('info'),
  LOG_PRETTY: z
    .enum(['true', 'false'])
    .default('false')
    .transform((v) => v === 'true'),
});

export type ScriptsConfig = z.infer<typeof schema>;

/** Validated config; throws (fail fast) on invalid values. */
export function loadScriptsConfig(env: NodeJS.ProcessEnv = process.env): ScriptsConfig {
  return schema.parse(env);
}
