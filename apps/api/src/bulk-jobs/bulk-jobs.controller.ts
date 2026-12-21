import { Body, Controller, Get, HttpCode, Param, Post, Res } from '@nestjs/common';
import { Response } from 'express';
import { WorkspaceId } from '../common/workspace.decorator';
import { BulkJobsService } from './bulk-jobs.service';
import { CreateBulkJobDto } from './dto/create-bulk-job.dto';

@Controller('bulk-jobs')
export class BulkJobsController {
  constructor(private readonly service: BulkJobsService) {}

  /** 202 for a new job AND for a replay of an identical active request. */
  @Post()
  @HttpCode(202)
  async submit(
    @WorkspaceId() ws: string,
    @Body() dto: CreateBulkJobDto,
    @Res({ passthrough: true }) res: Response,
  ) {
    const result = await this.service.submit(ws, dto);
    if (result.replayed) res.setHeader('Idempotent-Replayed', 'true');
    else res.setHeader('Location', `/bulk-jobs/${result.jobId}`);
    return result;
  }

  @Get(':id')
  progress(@WorkspaceId() ws: string, @Param('id') id: string) {
    return this.service.getProgress(ws, id);
  }
}
