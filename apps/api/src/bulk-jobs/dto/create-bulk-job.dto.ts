import { Type } from 'class-transformer';
import { IsDefined, IsIn, IsObject, IsOptional, IsUUID, Matches, ValidateNested } from 'class-validator';
import { OPPORTUNITY_STATUSES, Stage, STAGES } from '@app/domain/stages';
import { IsMoney } from '../../common/validators';

// Absolute ISO-8601 date-time only: an explicit offset (Z or ±hh:mm) is required, so a filter can never
// depend on the server's timezone or on "now".
const ABSOLUTE_ISO = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d{1,6})?)?(Z|[+-]\d{2}:\d{2})$/;
const DATE_MSG = '$property must be an absolute ISO-8601 date-time with offset, e.g. 2025-07-01T00:00:00Z';

export class BulkFilterDto {
  @IsOptional()
  @IsIn(STAGES)
  stage?: Stage;

  @IsOptional()
  @IsUUID('all')
  ownerId?: string;

  @IsOptional()
  @IsIn(OPPORTUNITY_STATUSES)
  status?: string;

  @IsOptional()
  @IsMoney()
  valueMin?: string | number;

  @IsOptional()
  @IsMoney()
  valueMax?: string | number;

  @IsOptional()
  @Matches(ABSOLUTE_ISO, { message: DATE_MSG })
  createdFrom?: string;

  @IsOptional()
  @Matches(ABSOLUTE_ISO, { message: DATE_MSG })
  createdTo?: string;
}

export class CreateBulkJobDto {
  @IsDefined()
  @IsObject()
  @ValidateNested()
  @Type(() => BulkFilterDto)
  filter!: BulkFilterDto;

  @IsIn(STAGES)
  targetStage!: Stage;
}
