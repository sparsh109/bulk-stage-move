/**
 * Submits the benchmark bulk move and follows it to completion.
 *   npm run bench:bulk -- [--api=http://localhost:3000] [--ws=<uuid>] [--out=bench-results/x] [--name=bulk-run]
 *                         [--filter='{"stage":"qualified"}'] [--target=proposal_sent]
 * Default request: { filter: { stage: "qualified", status: "open" }, targetStage: "proposal_sent" }
 * (exactly 50,000 items on the full profile, 2,000 on the small one).
 */
import { arg, bulkRequest, fmt, http, interruptSignal, LARGE_WS, outName, sleep, writeOut } from './lib';

export interface BulkResult {
  jobId: string;
  status: string;
  totalCount: number;
  movedCount: number;
  skippedCount: number;
  submitMs: number;
  queueWaitMs: number | null;
  timeToFirstProgressMs: number | null;
  /** Client-observed (poll resolution): submit → first poll after the snapshot phase finished. */
  snapshotDoneObservedMs: number | null;
  wallClockMs: number;
  processingSeconds: number | null;
  throughputItemsPerSec: number | null;
  attemptCount: number;
}

export async function runBulk(opts: {
  api: string;
  ws: string;
  pollMs?: number;
  log?: (s: string) => void;
  body?: unknown;
  /** Aborted → stop polling and return the progress so far (status 'interrupted'). */
  signal?: AbortSignal;
}): Promise<BulkResult> {
  const log = opts.log ?? ((s: string) => console.log(s));
  const body = opts.body ?? { filter: { stage: 'qualified', status: 'open' }, targetStage: 'proposal_sent' };
  const t0 = performance.now();
  const sub = await http(opts.api, opts.ws, 'POST', '/bulk-jobs', body);
  const submitMs = performance.now() - t0;
  if (sub.status !== 202) throw new Error(`submit failed: ${sub.status} ${JSON.stringify(sub.json)}`);
  const jobId = sub.json.jobId as string;
  log(
    `submitted job ${jobId}: total=${sub.json.totalCount} replayed=${sub.json.replayed} submit=${fmt(submitMs)}ms`,
  );

  let firstProgress: number | null = null;
  let snapshotDone: number | null = null;
  for (;;) {
    const p = (await http(opts.api, opts.ws, 'GET', `/bulk-jobs/${jobId}`)).json;
    const now = performance.now();
    const done = p.movedCount + p.skippedCount;
    if (firstProgress === null && done > 0) firstProgress = now - t0;
    if (snapshotDone === null && (p.phase === 'moving' || p.status === 'completed')) snapshotDone = now - t0;
    log(
      `[${fmt((now - t0) / 1000)}s] ${p.status.padEnd(10)} ${p.health.padEnd(9)} ${String(p.phase ?? '-').padEnd(12)} ` +
        `snap=${p.snapshottedCount} ${String(done).padStart(6)}/${p.totalCount} moved=${p.movedCount} ` +
        `skipped=${p.skippedCount} ips=${p.itemsPerSecond ?? '-'}`,
    );
    if (p.status === 'completed' || p.status === 'failed' || opts.signal?.aborted) {
      const wallClockMs = performance.now() - t0;
      const processingSeconds =
        p.startedAt && p.completedAt ? (Date.parse(p.completedAt) - Date.parse(p.startedAt)) / 1000 : null;
      return {
        jobId,
        status:
          opts.signal?.aborted && p.status !== 'completed' && p.status !== 'failed'
            ? 'interrupted'
            : p.status,
        totalCount: p.totalCount,
        movedCount: p.movedCount,
        skippedCount: p.skippedCount,
        submitMs: Math.round(submitMs),
        queueWaitMs: p.startedAt ? Date.parse(p.startedAt) - Date.parse(p.createdAt) : null,
        timeToFirstProgressMs: firstProgress === null ? null : Math.round(firstProgress),
        snapshotDoneObservedMs: snapshotDone === null ? null : Math.round(snapshotDone),
        wallClockMs: Math.round(wallClockMs),
        processingSeconds,
        throughputItemsPerSec: processingSeconds ? Math.round((done / processingSeconds) * 10) / 10 : null,
        attemptCount: p.attemptCount,
      };
    }
    await sleep(opts.pollMs ?? 500);
  }
}

if (require.main === module) {
  const api = arg('api', process.env.API_URL ?? 'http://localhost:3000')!;
  const ws = arg('ws', LARGE_WS)!;
  const body = bulkRequest();
  console.log(`request: ${JSON.stringify(body)}`);
  runBulk({ api, ws, body, signal: interruptSignal() }).then(
    (r) => {
      console.log('\nRESULT ' + JSON.stringify(r, null, 2));
      writeOut(arg('out'), outName('bulk-run'), r);
    },
    (e) => {
      console.error(e);
      process.exit(1);
    },
  );
}
