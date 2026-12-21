import * as fs from 'node:fs';
import * as path from 'node:path';
import * as dotenv from 'dotenv';
import { Client } from 'pg';

const MIGRATIONS_DIR = path.resolve(__dirname, '../../../shared/migrations/postgres');
// Arbitrary constant shared by every runner: serialises concurrent `migrate` invocations.
const MIGRATION_LOCK_KEY = 727272;

/**
 * Applies every migrations/*.sql not yet recorded in schema_migrations, in name order,
 * each in its own transaction. Returns the names applied (empty when already up to date).
 */
export async function migrate(
  databaseUrl: string,
  log: (m: string) => void = console.log,
): Promise<string[]> {
  const client = new Client({ connectionString: databaseUrl });
  await client.connect();
  const applied: string[] = [];
  try {
    // Session-level advisory lock: a second runner (e.g. two containers starting) waits here
    // instead of racing to apply the same file twice.
    await client.query('SELECT pg_advisory_lock($1)', [MIGRATION_LOCK_KEY]);

    await client.query(`CREATE TABLE IF NOT EXISTS schema_migrations (
      name       text PRIMARY KEY,
      applied_at timestamptz NOT NULL DEFAULT now()
    )`);

    const done = new Set(
      (await client.query<{ name: string }>('SELECT name FROM schema_migrations')).rows.map((r) => r.name),
    );
    const files = fs
      .readdirSync(MIGRATIONS_DIR)
      .filter((f) => f.endsWith('.sql'))
      .sort();

    for (const file of files) {
      if (done.has(file)) continue;
      const sql = fs.readFileSync(path.join(MIGRATIONS_DIR, file), 'utf8');
      // The file and its bookkeeping row commit together: a failed migration leaves no trace.
      await client.query('BEGIN');
      try {
        await client.query(sql);
        await client.query('INSERT INTO schema_migrations (name) VALUES ($1)', [file]);
        await client.query('COMMIT');
      } catch (e) {
        await client.query('ROLLBACK');
        throw e;
      }
      applied.push(file);
      log(`applied ${file}`);
    }
    if (applied.length === 0) log('migrations up to date');
  } finally {
    await client.query('SELECT pg_advisory_unlock($1)', [MIGRATION_LOCK_KEY]).catch(() => undefined);
    await client.end();
  }
  return applied;
}

if (require.main === module) {
  dotenv.config({ quiet: true } as dotenv.DotenvConfigOptions);
  const url = process.env.DATABASE_URL ?? 'postgres://postgres:postgres@localhost:5432/bulk';
  migrate(url).then(
    () => process.exit(0),
    (e) => {
      console.error(e);
      process.exit(1);
    },
  );
}
