import { Module } from '@nestjs/common';
import { APP_GUARD } from '@nestjs/core';
import { DbModule } from '@app/db/db.module';
import { ConfigModule } from '@app/domain/config.module';
import { WorkspaceGuard } from './common/workspace.guard';
import { BulkJobsModule } from './bulk-jobs/bulk-jobs.module';
import { OpportunitiesModule } from './opportunities/opportunities.module';

@Module({
  imports: [
    ConfigModule,
    DbModule.forRoot((cfg) => cfg.API_DB_POOL_MAX),
    OpportunitiesModule,
    BulkJobsModule,
  ],
  // Global guard: no route can run without a resolved workspace.
  providers: [{ provide: APP_GUARD, useClass: WorkspaceGuard }],
})
export class AppModule {}
