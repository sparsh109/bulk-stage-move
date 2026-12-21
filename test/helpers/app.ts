import { INestApplication, Type } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { AppModule } from '../../apps/api/src/app.module';
import { configureApp } from '../../apps/api/src/configure-app';
import { APP_CONFIG, AppConfig, loadConfig } from '@app/domain/config';

/** Boots the real API in-process (same pipes/filters as main.ts) with optional config overrides. */
export async function createTestApp(
  overrides: Partial<AppConfig> = {},
  extraControllers: Type<unknown>[] = [],
): Promise<INestApplication> {
  const moduleRef = await Test.createTestingModule({ imports: [AppModule], controllers: extraControllers })
    .overrideProvider(APP_CONFIG)
    .useValue({ ...loadConfig(), ...overrides })
    .compile();
  const app = moduleRef.createNestApplication({ logger: false });
  configureApp(app);
  await app.init();
  return app;
}
