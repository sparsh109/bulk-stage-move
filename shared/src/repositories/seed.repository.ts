import type { Queryable } from './db';

/** SQL used by the seed script. Generated entirely inside Postgres (generate_series): nothing streams through Node. */
export class SeedRepository {
  async truncateAll(db: Queryable): Promise<void> {
    await db.query(
      `TRUNCATE opportunity_transitions, bulk_job_items, bulk_jobs, opportunities, workspaces
       RESTART IDENTITY CASCADE`,
    );
  }

  /** Which of the given workspaces already have opportunities. */
  async workspacesWithRows(db: Queryable, ids: string[]): Promise<string[]> {
    const r = await db.query<{ workspace_id: string }>(
      `SELECT DISTINCT workspace_id FROM opportunities WHERE workspace_id = ANY($1::uuid[])`,
      [ids],
    );
    return r.rows.map((x) => x.workspace_id);
  }

  /** setseed() is per session: the caller must run every random() of the seed on the same connection. */
  async setSeed(db: Queryable, seed: number): Promise<void> {
    await db.query('SELECT setseed($1)', [seed]);
  }

  async upsertWorkspace(db: Queryable, id: string, name: string): Promise<void> {
    await db.query(`INSERT INTO workspaces (id, name) VALUES ($1, $2) ON CONFLICT (id) DO NOTHING`, [
      id,
      name,
    ]);
  }

  /**
   * Inserts `size` opportunities with an exact per-stage distribution.
   * `weights` are [stage, per-mille] constants (never user input) summing to 1000; they are turned into a
   * CASE over bucket = (g * 7919) % 1000 — 7919 is prime and coprime with 1000, so every block of 1000
   * consecutive rows hits each bucket exactly once. bigint: g * 7919 overflows int4 past ~271K rows.
   */
  async insertGenerated(
    db: Queryable,
    workspaceId: string,
    size: number,
    weights: readonly (readonly [string, number])[],
  ): Promise<void> {
    let cum = 0;
    const whens = weights.map(([stage, pm]) => {
      if (!/^[a-z_]+$/.test(stage) || !Number.isInteger(pm))
        throw new Error(`bad stage weight ${stage}=${pm}`);
      cum += pm;
      return `WHEN b.bucket < ${cum} THEN '${stage}'`;
    });
    if (cum !== 1000) throw new Error(`stage weights sum to ${cum}, expected 1000`);
    await db.query(
      `INSERT INTO opportunities (workspace_id, name, value, status, owner_id, stage, created_at, updated_at)
       SELECT $1::uuid,
              'Opportunity ' || g,
              round((exp(4 + random() * 6))::numeric, 2),           -- ≈ 55 … 22,000, skewed low
              CASE s.stage
                WHEN 'closed_won'  THEN 'won'
                WHEN 'closed_lost' THEN 'lost'
                WHEN 'on_hold'     THEN CASE WHEN g % 5 = 0 THEN 'abandoned' ELSE 'open' END
                ELSE 'open'
              END,
              ('00000000-0000-4000-8000-' || lpad(((g::bigint * 31) % 40)::text, 12, '0'))::uuid,  -- 40 owners
              s.stage,
              t.created_at,
              t.created_at
       FROM generate_series(1, $2::int) AS g
       CROSS JOIN LATERAL (SELECT (g::bigint * 7919) % 1000 AS bucket) AS b
       CROSS JOIN LATERAL (SELECT CASE ${whens.join(' ')} END AS stage) AS s
       -- ~18 months back, skewed towards recent
       CROSS JOIN LATERAL (SELECT now() - (power(random(), 1.5) * interval '548 days') AS created_at) AS t`,
      [workspaceId, size],
    );
  }

  async analyze(db: Queryable): Promise<void> {
    await db.query('ANALYZE');
  }

  async stageCounts(db: Queryable, workspaceId: string): Promise<Map<string, number>> {
    const r = await db.query<{ stage: string; n: number }>(
      `SELECT stage, count(*)::int AS n FROM opportunities WHERE workspace_id = $1 GROUP BY stage`,
      [workspaceId],
    );
    return new Map(r.rows.map((x) => [x.stage, x.n]));
  }
}
