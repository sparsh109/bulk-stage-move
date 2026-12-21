import { Type } from 'class-transformer';
import { IsIn, IsInt, IsOptional, IsUUID, Max, Min } from 'class-validator';
import { Stage, STAGES } from '@app/domain/stages';

export class ListOpportunitiesQuery {
  @IsIn(STAGES)
  stage!: Stage;

  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(200)
  limit?: number;

  /** Last `id` of the previous page (keyset pagination). */
  @IsOptional()
  @IsUUID('all')
  cursor?: string;
}
