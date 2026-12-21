import { ValidationOptions, ValidateBy } from 'class-validator';
import { normalizeMoney } from '@app/domain/money';

/** JSON number or decimal string, ≥ 0, at most 2 decimals. */
export function IsMoney(options?: ValidationOptions): PropertyDecorator {
  return ValidateBy(
    {
      name: 'isMoney',
      validator: {
        validate: (v: unknown) => normalizeMoney(v) !== null,
        defaultMessage: (a) => `${a?.property} must be a non-negative amount with at most 2 decimals`,
      },
    },
    options,
  );
}
