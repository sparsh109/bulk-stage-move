import { moneyToCents, normalizeMoney, OPPORTUNITY_STATUSES, STAGES } from '@bulk/shared';
import { z } from 'zod';
import { absoluteDate, money, uuid } from './common';

const filter = z
  .object({
    stage: z.enum(STAGES).optional(),
    ownerId: uuid.optional(),
    status: z.enum(OPPORTUNITY_STATUSES).optional(),
    valueMin: money.optional(),
    valueMax: money.optional(),
    createdFrom: absoluteDate.optional(),
    createdTo: absoluteDate.optional(),
  })
  .strict();
export type BulkFilterInput = z.infer<typeof filter>;

const cents = (v: string | number) => moneyToCents(normalizeMoney(v) as string);

export const submitBulkJobBody = z
  .object({ filter, targetStage: z.enum(STAGES) })
  .strict()
  .superRefine((b, ctx) => {
    const f = b.filter;
    const issue = (path: string, message: string) =>
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['filter', path], message });
    // Guards against "move everything".
    if (Object.values(f).every((v) => v === undefined)) issue('', 'filter must contain at least one field');
    if (f.stage !== undefined && f.stage === b.targetStage) issue('stage', 'must differ from targetStage');
    if (
      f.valueMin !== undefined &&
      f.valueMax !== undefined &&
      normalizeMoney(f.valueMin) &&
      normalizeMoney(f.valueMax)
    ) {
      if (cents(f.valueMin) > cents(f.valueMax)) issue('valueMin', 'must be <= filter.valueMax');
    }
    if (f.createdFrom !== undefined && f.createdTo !== undefined) {
      const from = new Date(f.createdFrom).getTime();
      const to = new Date(f.createdTo).getTime();
      if (!(from < to)) issue('createdFrom', 'must be < filter.createdTo');
    }
  });
export type SubmitBulkJobInput = z.infer<typeof submitBulkJobBody>;
