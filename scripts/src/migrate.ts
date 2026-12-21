/** Applies pending migrations from shared/migrations/postgres.   npm run migrate */
import { createLogger } from '@bulk/shared';
import { Migrator } from '@bulk/shared/repositories';
import { loadScriptsConfig } from './config/env';
import { exitOnSignal } from './utils/signals';

if (require.main === module) {
  const cfg = loadScriptsConfig();
  const logger = createLogger({ service: 'migrate', level: cfg.LOG_LEVEL, pretty: cfg.LOG_PRETTY });
  const migrator = new Migrator(cfg.DATABASE_URL, (msg) => logger.info(msg));
  exitOnSignal(logger, () => migrator.abort());
  migrator.run().then(
    () => process.exit(0),
    (e: Error) => {
      logger.error({ err: e }, 'migration failed');
      process.exit(1);
    },
  );
}
