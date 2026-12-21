import * as fs from 'node:fs';
import * as path from 'node:path';

export const LARGE_WS = '11111111-1111-4111-8111-111111111111';
export const SMALL_WS_2 = '22222222-2222-4222-8222-000000000002';

export function arg(name: string, def?: string): string | undefined {
  const hit = process.argv.find((a) => a === `--${name}` || a.startsWith(`--${name}=`));
  if (!hit) return def;
  return hit.includes('=') ? hit.slice(hit.indexOf('=') + 1) : 'true';
}

/**
 * The bulk request under test: `--filter=<json>` and `--target=<stage>`; default is the 50K benchmark request
 * (exactly 50,000 items on the full profile).
 */
export function bulkRequest(): { filter: Record<string, unknown>; targetStage: string } {
  const filter = arg('filter');
  return {
    filter: filter ? (JSON.parse(filter) as Record<string, unknown>) : { stage: 'qualified', status: 'open' },
    targetStage: arg('target', 'proposal_sent')!,
  };
}

/** Output file name: `--name=<base>` → `<base>.json`, so several runs can share one results folder. */
export const outName = (def: string): string => `${arg('name', def)}.json`;

export const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

export function percentile(sorted: number[], p: number): number {
  if (sorted.length === 0) return NaN;
  const idx = Math.min(sorted.length - 1, Math.ceil((p / 100) * sorted.length) - 1);
  return sorted[Math.max(0, idx)];
}

export async function http(
  api: string,
  ws: string,
  method: string,
  url: string,
  body?: unknown,
  // Boundary: JSON from the API under test; each caller reads only the fields it checks.
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
): Promise<{ status: number; json: any; headers: Headers }> {
  const res = await fetch(`${api}${url}`, {
    method,
    headers: { 'X-Workspace-Id': ws, ...(body ? { 'content-type': 'application/json' } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  return { status: res.status, json: text ? JSON.parse(text) : null, headers: res.headers };
}

/** Writes JSON to <dir>/<name> when an output dir is given. */
export function writeOut(dir: string | undefined, name: string, data: unknown): void {
  if (!dir) return;
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, name), JSON.stringify(data, null, 2) + '\n');
}

export const fmt = (n: number, d = 1) => (Number.isFinite(n) ? n.toFixed(d) : '-');

/**
 * §8.3: the first SIGINT/SIGTERM aborts the returned signal so load loops stop and partial results are
 * printed; a second one exits immediately.
 */
export function interruptSignal(): AbortSignal {
  const controller = new AbortController();
  for (const sig of ['SIGINT', 'SIGTERM'] as const) {
    process.on(sig, () => {
      if (controller.signal.aborted) process.exit(sig === 'SIGINT' ? 130 : 143);
      console.log(`\n${sig}: stopping, printing partial results (send again to exit now)`);
      controller.abort();
    });
  }
  return controller.signal;
}
