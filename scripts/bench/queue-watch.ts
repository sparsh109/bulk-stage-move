/**
 * Prints every change of one bulk job's BullMQ message as "<epoch ms> <state> stalled=<n> started=<n>" (until
 * SIGTERM/SIGINT). Used by kill-resume.sh to time the BullMQ side of a crash: a stalled check that moves a dead
 * worker's message back bumps `stalled` (seen even if the message goes back to active between two polls), each
 * redelivery or lease re-check bumps `started`.
 *   tsx scripts/bench/queue-watch.ts --job=<uuid> [--redis=redis://…] [--prefix=bulk] [--every=50]
 * Defaults: REDIS_URL / BULL_PREFIX from the environment (.env is loaded by the caller).
 */
import { BULK_QUEUE } from '@bulk/shared/messaging';
import { Queue } from 'bullmq';
import { Redis } from 'ioredis';
import { arg, sleep } from './lib';

async function main(): Promise<void> {
  const job = arg('job');
  if (!job) throw new Error('--job=<uuid> is required');
  const connection = new Redis(arg('redis', process.env.REDIS_URL ?? 'redis://localhost:6379')!, {
    maxRetriesPerRequest: null,
  });
  const queue = new Queue(BULK_QUEUE, {
    connection,
    prefix: arg('prefix', process.env.BULL_PREFIX ?? 'bulk'),
  });
  const every = Number(arg('every', '50'));
  let stop = false;
  for (const s of ['SIGTERM', 'SIGINT'] as const) process.on(s, () => (stop = true));
  let last = '';
  while (!stop) {
    let state: string;
    try {
      const m = await queue.getJob(job);
      state = m ? `${await m.getState()} stalled=${m.stalledCounter} started=${m.attemptsStarted}` : 'gone';
    } catch {
      state = 'redis-unreachable';
    }
    if (state !== last) {
      process.stdout.write(`${Date.now()} ${state}\n`);
      last = state;
    }
    await sleep(every);
  }
  await queue.close();
  connection.disconnect();
}

main().catch((err) => {
  process.stderr.write(`queue-watch: ${(err as Error).message}\n`);
  process.exit(1);
});
