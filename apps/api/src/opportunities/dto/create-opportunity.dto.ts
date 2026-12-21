import { IsIn, IsNotEmpty, IsOptional, IsString, IsUUID, MaxLength } from 'class-validator';
import { OPPORTUNITY_STATUSES, OpportunityStatus, Stage, STAGES } from '@app/domain/stages';
import { IsMoney } from '../../common/validators';

export class CreateOpportunityDto {
  @IsString()
  @IsNotEmpty()
  @MaxLength(500)
  name!: string;

  @IsMoney()
  value!: string | number;

  @IsUUID('all')
  ownerId!: string;

  @IsOptional()
  @IsIn(STAGES)
  stage?: Stage;

  @IsOptional()
  @IsIn(OPPORTUNITY_STATUSES)
  status?: OpportunityStatus;
}
