import type { Logger } from '@bulk/shared';

const EXIT_CODES = { SIGINT: 130, SIGTERM: 143 } as const;

/**
 * §8.3: on SIGINT/SIGTERM, abort the run (closing its connection makes Postgres roll back the open
 * transaction), log it and exit 130 / 143 — the conventional 128 + signal number.
 */
export function exitOnSignal(logger: Logger, abort: () => Promise<void>): void {
  let handling = false;
  for (const signal of ['SIGINT', 'SIGTERM'] as const) {
    process.on(signal, () => {
      if (handling) return;
      handling = true;
      void abort().finally(() => {
        logger.warn({ signal }, 'aborted; rolled back');
        logger.flush();
        process.exit(EXIT_CODES[signal]);
      });
    });
  }
}
