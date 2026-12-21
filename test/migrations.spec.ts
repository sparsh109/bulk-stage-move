/**
 * Proves: the schema the safety guarantees depend on exists exactly as designed — in particular the
 * partial unique indexes (uq_active_request, uq_one_running_per_ws, uq_transition_job_opp) and the
 * pending-cursor index. If a migration silently dropped one of them, idempotency / isolation / per-item
 * dedupe would degrade to app-level checks with races; this spec fails first.
 * Also proves the runner is idempotent (re-running applies nothing).
 */
import { migrate } from '@app/db/migrate';
import { TEST_DATABASE_URL } from './helpers/env';
import { closeTestPool, testPool } from './helpers/db';

afterAll(closeTestPool);

describe('migrations', () => {
  it('creates all tables', async () => {
    const r = await testPool().query<{ table_name: string }>(
      `SELECT table_name FROM information_schema.tables WHERE table_schema = 'public'`,
    );
    const tables = r.rows.map((x) => x.table_name);
    for (const t of [
      'workspaces',
      'opportunities',
      'bulk_jobs',
      'bulk_job_items',
      'opportunity_transitions',
      'schema_migrations',
    ]) {
      expect(tables).toContain(t);
    }
  });

  it('creates every named index, with the partial predicates', async () => {
    const r = await testPool().query<{ indexname: string; indexdef: string }>(
      `SELECT indexname, indexdef FROM pg_indexes WHERE schemaname = 'public'`,
    );
    const idx = new Map(r.rows.map((x) => [x.indexname, x.indexdef]));
    for (const name of [
      'ix_opp_ws_stage',
      'ix_opp_ws_owner',
      'ix_opp_ws_created',
      'uq_active_request',
      'uq_one_running_per_ws',
      'ix_jobs_status_created',
      'ix_items_pending',
      'uq_transition_job_opp',
      'ix_transition_opp',
    ]) {
      expect(idx.has(name)).toBe(true);
    }
    expect(idx.get('uq_active_request')).toMatch(/UNIQUE.*WHERE.*queued.*processing/);
    expect(idx.get('uq_one_running_per_ws')).toMatch(/UNIQUE.*WHERE.*processing/);
    expect(idx.get('uq_transition_job_opp')).toMatch(/UNIQUE.*WHERE.*bulk_job_id IS NOT NULL/);
    expect(idx.get('ix_items_pending')).toMatch(/WHERE.*pending/);
  });

  it('is idempotent: migrating again applies nothing', async () => {
    const applied = await migrate(TEST_DATABASE_URL, () => undefined);
    expect(applied).toEqual([]);
    const r = await testPool().query(`SELECT name FROM schema_migrations`);
    expect(r.rows.map((x) => x.name)).toContain('001_init.sql');
  });
});
