import { ValidationError } from '@bulk/shared';
import type { NextFunction, Request, Response } from 'express';
import type { ZodTypeAny } from 'zod';

export type InputSource = 'body' | 'query' | 'params';

/** Parses req[source] with the schema; the parsed value goes to res.locals.input (see inputOf). */
export function validate(schema: ZodTypeAny, source: InputSource) {
  return (req: Request, res: Response, next: NextFunction): void => {
    const r = schema.safeParse(req[source]);
    if (!r.success) {
      const details = r.error.issues.map((i) => ({ path: i.path.join('.'), message: i.message }));
      const message = details.map((d) => `${d.path || source}: ${d.message}`).join('; ');
      throw new ValidationError(message, details);
    }
    res.locals.input = r.data;
    next();
  };
}
