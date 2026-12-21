/**
 * Deterministic seed, generated entirely inside Postgres with generate_series (fast; nothing streams
 * through Node). Fixed workspace ids + setseed() make benchmark runs reproducible.
 *
 *   npm run seed -- --profile=small|full [--reset | --if-empty]
 */
import * as dotenv from 'dotenv';
import { Client } from 'pg';

export const LARGE_WS = '11111111-1111-4111-8111-111111111111';

export const SMALL_WORKSPACES = [2000, 2500, 3000, 4000, 5000].map((size, i) => ({
  id: `22222222-2222-4222-8222-00000000000${i + 1}`,
  name: `Small ${i + 1}`,
  size,
}));

export const PROFILES = { small: 20_000, full: 500_000 } as const;
export type Profile = keyof typeof PROFILES;

/** Uneven but exact stage distribution, per mille. Sums to 1000. */
export const STAGE_PERMILLE: [string, number][] = [
  ['new_lead', 180],
  ['contacted', 140],
  ['qualified', 100],
  ['demo_scheduled', 80],
  ['needs_analysis', 70],
  ['proposal_sent', 90],
  ['negotiation', 60],
  ['contract_sent', 40],
  ['verbal_commit', 30],
  ['closed_won', 80],
  ['closed_lost', 100],
  ['on_hold', 30],
];

/**
 * CASE expression mapping bucket (0..999) to a stage by cumulative weight. Built only from the
 * constants above (never from input), so interpolating it into SQL is safe.
 */
function stageCaseSql(): string {
  let cum = 0;
  const whens = STAGE_PERMILLE.map(([stage, pm]) => {
    cum += pm;
    return `WHEN b.bucket < ${cum} THEN '${stage}'`;
  });
  if (cum !== 1000) throw new Error(`stage weights sum to ${cum}, expected 1000`);
  return `CASE ${whens.join(' ')} END`;
}

export interface SeedOptions {
  profile: Profile;
  reset: boolean;
  /** Seed only if none of the fixed workspaces has rows; otherwise exit 0 without changes. */
  ifEmpty?: boolean;
  log?: (m: string) => void;
}

export async function seed(databaseUrl: string, opts: SeedOptions): Promise<void> {
  const log = opts.log ?? console.log;
  const workspaces = [{ id: LARGE_WS, name: 'Large', size: PROFILES[opts.profile] }, ...SMALL_WORKSPACES];
  // One client: setseed() is per session, and random() must run in the same session to be reproducible.
  const client = new Client({ connectionString: databaseUrl });
  await client.connect();
  try {
    if (opts.reset) {
      await client.query(
        `TRUNCATE opportunity_transitions, bulk_job_items, bulk_jobs, opportunities, workspaces
         RESTART IDENTITY CASCADE`,
      );
    } else {
      const existing = await client.query<{ workspace_id: string }>(
        `SELECT DISTINCT workspace_id FROM opportunities WHERE workspace_id = ANY($1::uuid[])`,
        [workspaces.map((w) => w.id)],
      );
      if (existing.rowCount && opts.ifEmpty) {
        // Safe re-run (docker compose re-runs this service whenever api/worker start): never touch data.
        log(`already seeded (workspace ${existing.rows[0].workspace_id} has rows); skipping`);
        return;
      }
      if (existing.rowCount) {
        throw new Error(
          `workspace ${existing.rows[0].workspace_id} already has rows; re-run with --reset to start over`,
        );
      }
    }

    await client.query('SELECT setseed(0.42)');
    const started = Date.now();
    for (const ws of workspaces) {
      await client.query(`INSERT INTO workspaces (id, name) VALUES ($1, $2) ON CONFLICT (id) DO NOTHING`, [
        ws.id,
        ws.name,
      ]);
      // bucket = (g * 7919) % 1000 in bigint (g * 7919 overflows int4 past ~271K rows): 7919 is prime and coprime with 1000, so every block of 1000
      // consecutive rows hits each bucket exactly once → exact per-stage proportions.
      await client.query(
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
         CROSS JOIN LATERAL (SELECT ${stageCaseSql()} AS stage) AS s
         -- ~18 months back, skewed towards recent
         CROSS JOIN LATERAL (SELECT now() - (power(random(), 1.5) * interval '548 days') AS created_at) AS t`,
        [ws.id, ws.size],
      );
      log(`seeded ${ws.name.padEnd(8)} ${ws.id}  ${ws.size.toLocaleString('en-US')} rows`);
    }
    await client.query('ANALYZE');
    log(`seed done in ${((Date.now() - started) / 1000).toFixed(1)}s`);

    const summary = await client.query<{ stage: string; n: number }>(
      `SELECT stage, count(*)::int AS n FROM opportunities WHERE workspace_id = $1 GROUP BY stage`,
      [LARGE_WS],
    );
    const byStage = new Map(summary.rows.map((r) => [r.stage, r.n]));
    log(`Large workspace per-stage counts:`);
    for (const [stage] of STAGE_PERMILLE) {
      log(`  ${stage.padEnd(16)} ${(byStage.get(stage) ?? 0).toLocaleString('en-US').padStart(8)}`);
    }
  } finally {
    await client.end();
  }
}

function parseArgs(argv: string[]): SeedOptions {
  const profileArg = argv.find((a) => a.startsWith('--profile='))?.split('=')[1] ?? 'small';
  if (!(profileArg in PROFILES))
    throw new Error(`--profile must be one of: ${Object.keys(PROFILES).join(', ')}`);
  const reset = argv.includes('--reset');
  const ifEmpty = argv.includes('--if-empty');
  if (reset && ifEmpty) throw new Error('--reset and --if-empty are mutually exclusive');
  return { profile: profileArg as Profile, reset, ifEmpty };
}

if (require.main === module) {
  dotenv.config({ quiet: true } as dotenv.DotenvConfigOptions);
  const url = process.env.DATABASE_URL ?? 'postgres://postgres:postgres@localhost:5432/bulk';
  seed(url, parseArgs(process.argv.slice(2))).then(
    () => process.exit(0),
    (e: Error) => {
      console.error(`seed failed: ${e.message}`);
      process.exit(1);
    },
  );
}
