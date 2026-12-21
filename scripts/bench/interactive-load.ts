/**
 * Interactive latency with and without a concurrent 50K bulk move, same vs. different workspace.
 *   npm run bench:load -- [--api=http://localhost:3000] [--vus=10] [--duration=30] [--profile=full]
 *                         [--phases=1,2,3,4] [--no-reseed] [--out=bench-results/x] [--name=interactive-load]
 *                         [--filter=<json>] [--target=<stage>]   (bulk request of phases 3/4; default = the 50K one)
 *
 * Fixed virtual-user concurrency; each VU iteration = GET /opportunities?stage=<random>&limit=50
 * + PATCH /opportunities/:id/stage on a random opportunity of the workspace (ids preloaded from the DB).
 * Phases: 1 baseline large ws · 2 baseline small ws 2 · 3 during bulk, large ws (same) ·
 *         4 during bulk, small ws 2 (different). The DB is re-seeded before each bulk run (and before the
 *         baselines) so the bulk source set is exactly the same every time.
 * Requires the api and worker to be running, and DATABASE_URL to point at the same database.
 */
import * as dotenv from 'dotenv';
import { Pool } from 'pg';
import { STAGES } from '@bulk/shared';
import { Profile, seed } from '../src/seed';
import { BulkResult, runBulk } from './bulk-run';
import {
  arg,
  bulkRequest,
  fmt,
  http,
  interruptSignal,
  LARGE_WS,
  outName,
  percentile,
  SMALL_WS_2,
  sleep,
  writeOut,
} from './lib';

dotenv.config({ quiet: true } as dotenv.DotenvConfigOptions);

interface OpStats {
  count: number;
  errors: number;
  p50: number;
  p95: number;
  p99: number;
  max: number;
}
export interface LoadResult {
  phase: string;
  workspace: string;
  vus: number;
  seconds: number;
  rps: number;
  all: OpStats;
  list: OpStats;
  move: OpStats;
  bulk?: BulkResult;
}

const stats = (lat: number[], errors: number): OpStats => {
  const s = [...lat].sort((a, b) => a - b);
  const r = (n: number) => Math.round(n * 10) / 10;
  return {
    count: s.length,
    errors,
    p50: r(percentile(s, 50)),
    p95: r(percentile(s, 95)),
    p99: r(percentile(s, 99)),
    max: r(s[s.length - 1] ?? NaN),
  };
};

export async function runLoad(opts: {
  api: string;
  ws: string;
  ids: string[];
  vus: number;
  durationMs: number;
  until?: Promise<unknown>;
  signal?: AbortSignal;
}): Promise<Omit<LoadResult, 'phase' | 'workspace'>> {
  const lat = { list: [] as number[], move: [] as number[] };
  const err = { list: 0, move: 0 };
  let stop = false;
  const timer = setTimeout(() => (stop = true), opts.durationMs);
  opts.until?.finally(() => (stop = true));
  opts.signal?.addEventListener('abort', () => (stop = true));
  const pick = <T>(a: readonly T[]) => a[Math.floor(Math.random() * a.length)];

  const timed = async (kind: 'list' | 'move', fn: () => Promise<{ status: number }>) => {
    const t = performance.now();
    try {
      const r = await fn();
      lat[kind].push(performance.now() - t);
      if (r.status >= 300) err[kind]++;
    } catch {
      lat[kind].push(performance.now() - t);
      err[kind]++;
    }
  };

  const started = performance.now();
  await Promise.all(
    Array.from({ length: opts.vus }, async () => {
      while (!stop) {
        await timed('list', () =>
          http(opts.api, opts.ws, 'GET', `/opportunities?stage=${pick(STAGES)}&limit=50`),
        );
        if (stop) break;
        await timed('move', () =>
          http(opts.api, opts.ws, 'PATCH', `/opportunities/${pick(opts.ids)}/stage`, {
            toStage: pick(STAGES),
          }),
        );
      }
    }),
  );
  clearTimeout(timer);
  const seconds = (performance.now() - started) / 1000;
  const all = [...lat.list, ...lat.move];
  return {
    vus: opts.vus,
    seconds: Math.round(seconds * 10) / 10,
    rps: Math.round((all.length / seconds) * 10) / 10,
    all: stats(all, err.list + err.move),
    list: stats(lat.list, err.list),
    move: stats(lat.move, err.move),
  };
}

export function printTable(rows: LoadResult[]): string {
  const head =
    'phase                                  | reqs  | err | rps    | p50 ms | p95 ms | p99 ms | max ms';
  const lines = rows.map(
    (r) =>
      `${r.phase.padEnd(38)} | ${String(r.all.count).padStart(5)} | ${String(r.all.errors).padStart(3)} | ` +
      `${fmt(r.rps).padStart(6)} | ${fmt(r.all.p50).padStart(6)} | ${fmt(r.all.p95).padStart(6)} | ` +
      `${fmt(r.all.p99).padStart(6)} | ${fmt(r.all.max).padStart(6)}`,
  );
  return [head, '-'.repeat(head.length), ...lines].join('\n');
}

async function main() {
  const api = arg('api', process.env.API_URL ?? 'http://localhost:3000')!;
  const vus = Number(arg('vus', '10'));
  const durationMs = Number(arg('duration', '30')) * 1000;
  const profile = arg('profile', 'full') as Profile;
  const phases = new Set((arg('phases', '1,2,3,4') ?? '').split(',').map(Number));
  const reseed = arg('no-reseed') === undefined;
  const out = arg('out');
  const body = bulkRequest();
  const dbUrl = process.env.DATABASE_URL ?? 'postgres://postgres:postgres@localhost:5432/bulk';
  const pool = new Pool({ connectionString: dbUrl, max: 2 });
  const signal = interruptSignal(); // Ctrl-C: finish the current phase early and print what we have

  const freshDataset = async () => {
    if (!reseed) return;
    console.log(`re-seeding (${profile}) so the bulk source set is exact…`);
    await seed(dbUrl, { profile, reset: true });
  };
  const idsOf = async (ws: string) =>
    (
      await pool.query<{ id: string }>(`SELECT id FROM opportunities WHERE workspace_id = $1 LIMIT 5000`, [
        ws,
      ])
    ).rows.map((r) => r.id);

  const results: LoadResult[] = [];
  const record = (r: LoadResult) => {
    results.push(r);
    console.log(`\n${printTable([r])}\n`);
    writeOut(out, outName('interactive-load'), results);
  };

  if (phases.has(1) || phases.has(2)) await freshDataset();
  if (phases.has(1) && !signal.aborted) {
    console.log('phase 1: baseline, large workspace');
    record({
      phase: '1 baseline · large ws',
      workspace: LARGE_WS,
      ...(await runLoad({ api, ws: LARGE_WS, ids: await idsOf(LARGE_WS), vus, durationMs, signal })),
    });
  }
  if (phases.has(2) && !signal.aborted) {
    console.log('phase 2: baseline, small workspace 2');
    record({
      phase: '2 baseline · small ws 2',
      workspace: SMALL_WS_2,
      ...(await runLoad({ api, ws: SMALL_WS_2, ids: await idsOf(SMALL_WS_2), vus, durationMs, signal })),
    });
  }
  for (const [n, ws, label] of [
    [3, LARGE_WS, '3 during bulk · large ws (same)'],
    [4, SMALL_WS_2, '4 during bulk · small ws 2 (different)'],
  ] as const) {
    if (!phases.has(n) || signal.aborted) continue;
    await freshDataset();
    const ids = await idsOf(ws);
    console.log(`phase ${n}: ${label}`);
    // Bulk job on the LARGE workspace in both phases; load on the same or a different workspace.
    const bulk = runBulk({ api, ws: LARGE_WS, body, log: () => undefined, signal });
    await sleep(0);
    const load = await runLoad({ api, ws, ids, vus, durationMs, until: bulk, signal });
    const b = await bulk;
    console.log(
      `   bulk: ${b.movedCount} moved, ${b.skippedCount} skipped in ${fmt(b.wallClockMs / 1000)}s ` +
        `(${b.throughputItemsPerSec} items/s)`,
    );
    record({ phase: label, workspace: ws, ...load, bulk: b });
  }

  console.log(`\nSUMMARY${signal.aborted ? ' (interrupted: partial)' : ''}\n` + printTable(results));
  await pool.end();
}

if (require.main === module) {
  main().catch((e) => {
    console.error(e);
    process.exit(1);
  });
}
