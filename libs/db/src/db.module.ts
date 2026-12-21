import { DynamicModule, Global, Inject, Module, OnApplicationShutdown } from '@nestjs/common';
import { Pool } from 'pg';
import { APP_CONFIG, AppConfig } from '@app/domain/config';
import { createPool, PG_POOL } from './pool';

/**
 * Provides PG_POOL. The api and the worker each build their OWN pool with their own size
 * (API_DB_POOL_MAX vs WORKER_DB_POOL_MAX), so bulk work can never exhaust interactive connections.
 */
@Global()
@Module({})
export class DbModule implements OnApplicationShutdown {
  constructor(@Inject(PG_POOL) private readonly pool: Pool) {}

  static forRoot(poolMax: (cfg: AppConfig) => number): DynamicModule {
    return {
      module: DbModule,
      providers: [
        {
          provide: PG_POOL,
          inject: [APP_CONFIG],
          useFactory: (cfg: AppConfig) => createPool(cfg.DATABASE_URL, poolMax(cfg)),
        },
      ],
      exports: [PG_POOL],
    };
  }

  async onApplicationShutdown(): Promise<void> {
    await this.pool.end();
  }
}
