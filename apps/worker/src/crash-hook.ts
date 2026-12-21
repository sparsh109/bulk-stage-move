import { AppConfig } from '@app/domain/config';

/**
 * TEST ONLY. With CRASH_AFTER_BATCHES = N, the (N+1)-th batch of this process SIGKILLs the process after
 * all of that batch's writes and before its COMMIT — proving a mid-transaction kill leaves no partial batch.
 * Returns undefined when the env var is not set (production), so no hook runs at all.
 */
export function createCrashHook(cfg: AppConfig): (() => void) | undefined {
  const n = cfg.CRASH_AFTER_BATCHES;
  if (n === undefined) return undefined;
  let batches = 0;
  return () => {
    batches++;
    if (batches === n + 1) {
      console.log(JSON.stringify({ msg: 'crash hook: SIGKILL before commit', batch: batches }));
      process.kill(process.pid, 'SIGKILL');
      throw new Error('unreachable: SIGKILL sent'); // belt and braces: a throw would roll back too
    }
  };
}
