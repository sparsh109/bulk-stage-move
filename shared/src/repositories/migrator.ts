import * as fs from 'node:fs';
import * as path from 'node:path';
import { Client } from 'pg';

// shared/migrations/postgres, from both shared/src/repositories and shared/dist/repositories.
export const MIGRATIONS_DIR = path.resolve(__dirname, '../../migrations/postgres');
// Arbitrary constant shared by every runner: serialises concurrent `migrate` invocations.
const MIGRATION_LOCK_KEY = 727272;

/**
 * Applies every migrations/postgres/*.sql not yet recorded in schema_migrations, in name order, each in
 * its own transaction. Returns the names applied (empty when already up to date).
 */
export class Migrator {
  constructor(
    private readonly databaseUrl: string,
    private readonly log: (msg: string) => void = () => undefined,
    private readonly dir: string = MIGRATIONS_DIR,
  ) {}

  /** The client currently migrating, so a signal handler can abort it (rollback by disconnecting). */
  private client: Client | undefined;

  async run(): Promise<string[]> {
    const client = new Client({ connectionString: this.databaseUrl, application_name: 'migrate' });
    this.client = client;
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
        .readdirSync(this.dir)
        .filter((f) => f.endsWith('.sql'))
        .sort();
      for (const file of files) {
        if (done.has(file)) continue;
        const sql = fs.readFileSync(path.join(this.dir, file), 'utf8');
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
        this.log(`applied ${file}`);
      }
      if (applied.length === 0) this.log('migrations up to date');
    } finally {
      await client.query('SELECT pg_advisory_unlock($1)', [MIGRATION_LOCK_KEY]).catch(() => undefined);
      await client.end().catch(() => undefined);
      this.client = undefined;
    }
    return applied;
  }

  /**
   * Abort an in-progress run: closing the connection makes Postgres roll back the open transaction
   * (and release the advisory lock). Used by signal handlers.
   */
  async abort(): Promise<void> {
    await this.client?.end().catch(() => undefined);
  }
}
