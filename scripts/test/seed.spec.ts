/**
 * Proves: the seed is exact and reproducible — the benchmark relies on `stage=qualified, status=open`
 * matching EXACTLY 10% of the large workspace (50,000 in the full profile; 2,000 in the small one).
 * If the stage bucketing or the status rule changed, benchmark numbers would silently stop being comparable.
 */
import { closeTestPool, resetDb, TEST_DATABASE_URL, testPool } from '@bulk/shared/fixtures';
import { LARGE_WS, parseSeedArgs, seed, SMALL_WORKSPACES, STAGE_PERMILLE } from '../src/seed';

afterAll(async () => {
  await resetDb();
  await closeTestPool();
});

describe('seed --profile=small', () => {
  beforeAll(async () => {
    await seed(TEST_DATABASE_URL, { profile: 'small', reset: true });
  });

  it('large workspace: 20,000 rows with exact per-stage proportions', async () => {
    const r = await testPool().query<{ stage: string; n: number }>(
      `SELECT stage, count(*)::int AS n FROM opportunities WHERE workspace_id = $1 GROUP BY stage`,
      [LARGE_WS],
    );
    const counts = Object.fromEntries(r.rows.map((x) => [x.stage, x.n]));
    const expected = Object.fromEntries(STAGE_PERMILLE.map(([s, pm]) => [s, (20000 * pm) / 1000]));
    expect(counts).toEqual(expected);
    expect(expected.qualified).toBe(2000);
  });

  it('5 small workspaces with the documented sizes', async () => {
    const r = await testPool().query<{ id: string; name: string; n: number }>(
      `SELECT w.id, w.name, count(o.id)::int AS n
       FROM workspaces w LEFT JOIN opportunities o ON o.workspace_id = w.id
       WHERE w.id <> $1 GROUP BY w.id, w.name ORDER BY w.id`,
      [LARGE_WS],
    );
    expect(r.rows).toEqual(SMALL_WORKSPACES.map((w) => ({ id: w.id, name: w.name, n: w.size })));
    expect(SMALL_WORKSPACES.map((w) => w.size)).toEqual([2000, 2500, 3000, 4000, 5000]);
  });

  it('status is consistent with stage; benchmark source set is exact', async () => {
    const bad = await testPool().query(
      `SELECT count(*)::int AS n FROM opportunities WHERE NOT (
         (stage = 'closed_won'  AND status = 'won') OR
         (stage = 'closed_lost' AND status = 'lost') OR
         (stage = 'on_hold'     AND status IN ('open','abandoned')) OR
         (stage NOT IN ('closed_won','closed_lost','on_hold') AND status = 'open'))`,
    );
    expect(bad.rows[0].n).toBe(0);
    const src = await testPool().query(
      `SELECT count(*)::int AS n FROM opportunities
       WHERE workspace_id = $1 AND stage = 'qualified' AND status = 'open'`,
      [LARGE_WS],
    );
    expect(src.rows[0].n).toBe(2000);
    const abandoned = await testPool().query(
      `SELECT count(*)::int AS n FROM opportunities WHERE workspace_id = $1 AND status = 'abandoned'`,
      [LARGE_WS],
    );
    expect(abandoned.rows[0].n).toBeGreaterThan(0);
  });

  it('40 fixed owners, values and dates in the documented ranges', async () => {
    const r = await testPool().query(
      `SELECT count(DISTINCT owner_id)::int AS owners, min(value)::float AS vmin, max(value)::float AS vmax,
              bool_and(created_at > now() - interval '549 days' AND created_at <= now()) AS dates_ok,
              bool_and(updated_at = created_at) AS upd_ok, count(*) FILTER (WHERE version <> 1)::int AS v
       FROM opportunities WHERE workspace_id = $1`,
      [LARGE_WS],
    );
    expect(r.rows[0]).toMatchObject({ owners: 40, dates_ok: true, upd_ok: true, v: 0 });
    expect(r.rows[0].vmin).toBeGreaterThanOrEqual(54.59);
    expect(r.rows[0].vmax).toBeLessThanOrEqual(22026.47);
  });

  it('refuses to seed over existing rows without --reset', async () => {
    await expect(seed(TEST_DATABASE_URL, { profile: 'small', reset: false })).rejects.toThrow(
      /already has rows/,
    );
  });

  it('--if-empty skips an already-seeded database without touching data (safe on container restart)', async () => {
    // docker compose re-runs the seed service whenever api/worker are (re)started; it must never wipe data.
    const [one] = (
      await testPool().query<{ id: string }>(`SELECT id FROM opportunities WHERE workspace_id = $1 LIMIT 1`, [
        LARGE_WS,
      ])
    ).rows;
    await testPool().query(`UPDATE opportunities SET stage = 'on_hold', version = 99 WHERE id = $1`, [
      one.id,
    ]);
    await testPool().query(
      `INSERT INTO bulk_jobs (id, workspace_id, request_hash, filters, target_stage)
                            VALUES (gen_random_uuid(), $1, 'h', '{}', 'on_hold')`,
      [LARGE_WS],
    );

    await expect(
      seed(TEST_DATABASE_URL, { profile: 'small', reset: false, ifEmpty: true }),
    ).resolves.toBeUndefined();

    const after = await testPool().query(
      `SELECT stage, version::int AS version FROM opportunities WHERE id = $1`,
      [one.id],
    );
    expect(after.rows[0]).toEqual({ stage: 'on_hold', version: 99 });
    const jobs = await testPool().query(`SELECT count(*)::int AS n FROM bulk_jobs`);
    expect(jobs.rows[0].n).toBe(1);
    const total = await testPool().query(`SELECT count(*)::int AS n FROM opportunities`);
    expect(total.rows[0].n).toBe(20000 + 2000 + 2500 + 3000 + 4000 + 5000);
  });

  it('--if-empty seeds an empty database', async () => {
    await resetDb();
    await seed(TEST_DATABASE_URL, { profile: 'small', reset: false, ifEmpty: true });
    const total = await testPool().query(`SELECT count(*)::int AS n FROM opportunities`);
    expect(total.rows[0].n).toBe(36500);
  });

  it('--reset is idempotent and values are reproducible (setseed)', async () => {
    const sum = async () =>
      (await testPool().query(`SELECT sum(value)::text AS s, count(*)::int AS n FROM opportunities`)).rows[0];
    const before = await sum();
    await seed(TEST_DATABASE_URL, { profile: 'small', reset: true });
    expect(await sum()).toEqual(before);
    expect(before.n).toBe(20000 + 2000 + 2500 + 3000 + 4000 + 5000);
  });
});

describe('seed --profile=full', () => {
  // The benchmark dataset: 500,000 rows. Row numbers above ~271K overflow int4 in `g * 7919`, so this
  // profile must be exercised for real, not just the small one.
  it('large workspace: 500,000 rows, exactly 50,000 qualified/open', async () => {
    await seed(TEST_DATABASE_URL, { profile: 'full', reset: true });
    const r = await testPool().query<{ stage: string; n: number }>(
      `SELECT stage, count(*)::int AS n FROM opportunities WHERE workspace_id = $1 GROUP BY stage`,
      [LARGE_WS],
    );
    const counts = Object.fromEntries(r.rows.map((x) => [x.stage, x.n]));
    expect(counts).toEqual(Object.fromEntries(STAGE_PERMILLE.map(([s, pm]) => [s, (500000 * pm) / 1000])));
    const src = await testPool().query(
      `SELECT count(*)::int AS n FROM opportunities
       WHERE workspace_id = $1 AND stage = 'qualified' AND status = 'open'`,
      [LARGE_WS],
    );
    expect(src.rows[0].n).toBe(50000);
  }, 180000);
});

describe('parseSeedArgs', () => {
  it('parses profile and flags, rejects contradictions', () => {
    expect(parseSeedArgs(['--profile=full', '--reset'])).toEqual({
      profile: 'full',
      reset: true,
      ifEmpty: false,
    });
    expect(parseSeedArgs(['--if-empty'])).toEqual({ profile: 'small', reset: false, ifEmpty: true });
    expect(() => parseSeedArgs(['--reset', '--if-empty'])).toThrow(/mutually exclusive/);
    expect(() => parseSeedArgs(['--profile=huge'])).toThrow(/profile/);
  });
});
