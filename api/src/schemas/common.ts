import { normalizeMoney, UUID_RE } from '@bulk/shared';
import { z } from 'zod';

export const uuid = z.string().regex(UUID_RE, 'must be a UUID');

/** JSON number or decimal string, >= 0, at most 2 decimals, fits numeric(14,2). Kept as received. */
export const money = z
  .union([z.number(), z.string()])
  .refine((v) => normalizeMoney(v) !== null, 'must be a non-negative amount with at most 2 decimals');

// Absolute ISO-8601 date-time only: an explicit offset (Z or ±hh:mm) is required, so a filter can never
// depend on the server's timezone or on "now".
const ABSOLUTE_ISO = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d{1,6})?)?(Z|[+-]\d{2}:\d{2})$/;

export const absoluteDate = z
  .string()
  .regex(ABSOLUTE_ISO, 'must be an absolute ISO-8601 date-time with offset, e.g. 2025-07-01T00:00:00Z')
  .refine((v) => !Number.isNaN(new Date(v).getTime()), 'is not a valid date');
