import 'reflect-metadata';
import { NestFactory } from '@nestjs/core';
import { APP_CONFIG, AppConfig } from '@app/domain/config';
import { AppModule } from './app.module';
import { configureApp } from './configure-app';

async function bootstrap() {
  const app = await NestFactory.create(AppModule);
  configureApp(app);
  app.enableShutdownHooks();
  const cfg = app.get<AppConfig>(APP_CONFIG);
  await app.listen(cfg.PORT);
  console.log(JSON.stringify({ msg: 'api listening', port: cfg.PORT }));
}
void bootstrap();
