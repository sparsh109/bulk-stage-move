import { Body, Controller, Get, HttpCode, Param, Patch, Post, Query } from '@nestjs/common';
import { WorkspaceId } from '../common/workspace.decorator';
import { CreateOpportunityDto } from './dto/create-opportunity.dto';
import { ListOpportunitiesQuery } from './dto/list-opportunities.query';
import { MoveStageDto } from './dto/move-stage.dto';
import { OpportunitiesService } from './opportunities.service';

@Controller('opportunities')
export class OpportunitiesController {
  constructor(private readonly service: OpportunitiesService) {}

  @Post()
  @HttpCode(201)
  create(@WorkspaceId() ws: string, @Body() dto: CreateOpportunityDto) {
    return this.service.create(ws, dto);
  }

  @Patch(':id/stage')
  @HttpCode(200)
  move(@WorkspaceId() ws: string, @Param('id') id: string, @Body() dto: MoveStageDto) {
    return this.service.moveStage(ws, id, dto.toStage);
  }

  @Get()
  list(@WorkspaceId() ws: string, @Query() q: ListOpportunitiesQuery) {
    return this.service.list(ws, q.stage, q.limit ?? 50, q.cursor);
  }
}
