import type { Logger } from '@bulk/shared';

/**
 * TEST ONLY. With N set (CRASH_AFTER_BATCHES / CRASH_DURING_SNAPSHOT_AFTER_CHUNKS), the (N+1)-th
 * transaction of that kind in this process SIGKILLs the process after all its writes and before its COMMIT,
 * proving a mid-transaction kill leaves no partial batch or chunk.
 * Returns undefined when the variable is not set (production), so no hook runs at all.
 */
export function createCrashHook(
  after: number | undefined,
  logger: Logger,
  kind: string,
): (() => void) | undefined {
  if (after === undefined) return undefined;
  let count = 0;
  return () => {
    count++;
    if (count === after + 1) {
      logger.fatal({ kind, n: count }, 'crash hook: SIGKILL before commit');
      process.kill(process.pid, 'SIGKILL');
      throw new Error('unreachable: SIGKILL sent'); // belt and braces: a throw would roll back too
    }
  };
}
