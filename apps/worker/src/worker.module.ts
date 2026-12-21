import { Module } from '@nestjs/common';
import { DbModule } from '@app/db/db.module';
import { ConfigModule } from '@app/domain/config.module';
import { WorkerService } from './worker.service';

@Module({
  // Separate, small pool (slots + 1): bulk work can never starve the API's connections.
  imports: [ConfigModule, DbModule.forRoot((cfg) => cfg.WORKER_DB_POOL_MAX)],
  providers: [WorkerService],
})
export class WorkerModule {}
