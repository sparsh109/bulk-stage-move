import { IsIn } from 'class-validator';
import { Stage, STAGES } from '@app/domain/stages';

export class MoveStageDto {
  @IsIn(STAGES)
  toStage!: Stage;
}
