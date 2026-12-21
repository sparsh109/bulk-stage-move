import 'reflect-metadata';
import { NestFactory } from '@nestjs/core';
import { loadConfig } from '@app/domain/config';
import { WorkerModule } from './worker.module';

async function bootstrap() {
  try {
    loadConfig(); // fail fast on invalid config (e.g. statement timeout >= lease)
  } catch (e) {
    console.error(JSON.stringify({ msg: 'invalid worker config', error: (e as Error).message }));
    process.exit(1);
  }
  const app = await NestFactory.createApplicationContext(WorkerModule, { logger: ['error', 'warn'] });

  // Graceful shutdown. Equivalent to app.enableShutdownHooks(), except that Nest re-raises the signal
  // after closing (exit status 143); we exit 0 so `docker compose stop` reports a clean stop.
  // app.close() → WorkerService.beforeApplicationShutdown (finish batch, release lease) → pool.end().
  let closing = false;
  for (const signal of ['SIGTERM', 'SIGINT'] as const) {
    process.on(signal, () => {
      if (closing) return;
      closing = true;
      app.close().then(
        () => process.exit(0),
        (e) => {
          console.error(JSON.stringify({ msg: 'shutdown failed', error: (e as Error).message }));
          process.exit(1);
        },
      );
    });
  }
}
void bootstrap();
