import { OPPORTUNITY_STATUSES, STAGES } from '@bulk/shared';
import { z } from 'zod';
import { money, uuid } from './common';

// .strict(): unknown fields are rejected, never silently ignored.
export const createOpportunityBody = z
  .object({
    name: z.string().min(1).max(500),
    value: money,
    ownerId: uuid,
    stage: z.enum(STAGES).optional(),
    status: z.enum(OPPORTUNITY_STATUSES).optional(),
  })
  .strict();
export type CreateOpportunityInput = z.infer<typeof createOpportunityBody>;

export const moveStageBody = z.object({ toStage: z.enum(STAGES) }).strict();
export type MoveStageInput = z.infer<typeof moveStageBody>;

export const listOpportunitiesQuery = z
  .object({
    stage: z.enum(STAGES),
    limit: z
      .string()
      .regex(/^\d+$/, 'must be an integer')
      .transform(Number)
      .pipe(z.number().int().min(1).max(200))
      .optional(),
    /** Last `id` of the previous page (keyset pagination). */
    cursor: uuid.optional(),
  })
  .strict();
export type ListOpportunitiesInput = z.infer<typeof listOpportunitiesQuery>;
