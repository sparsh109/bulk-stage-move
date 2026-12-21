import type { Logger } from '@bulk/shared';

/**
 * TEST ONLY. With CRASH_AFTER_BATCHES = N, the (N+1)-th batch of this process SIGKILLs the process after
 * all of that batch's writes and before its COMMIT — proving a mid-transaction kill leaves no partial batch.
 * Returns undefined when the variable is not set (production), so no hook runs at all.
 */
export function createCrashHook(afterBatches: number | undefined, logger: Logger): (() => void) | undefined {
  if (afterBatches === undefined) return undefined;
  let batches = 0;
  return () => {
    batches++;
    if (batches === afterBatches + 1) {
      logger.fatal({ batch: batches }, 'crash hook: SIGKILL before commit');
      process.kill(process.pid, 'SIGKILL');
      throw new Error('unreachable: SIGKILL sent'); // belt and braces: a throw would roll back too
    }
  };
}
