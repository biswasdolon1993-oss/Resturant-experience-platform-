import { z } from 'zod';
import { ApplicationError } from '../../../src/shared-kernel/errors.ts';

/** Validates an untrusted value and returns the typed result or a safe application error. */
export function validateRequest<TSchema extends z.ZodType>(
  schema: TSchema,
  value: unknown,
): z.output<TSchema> {
  const result = schema.safeParse(value);
  if (!result.success) {
    throw new ApplicationError('VALIDATION_FAILED', 'Request validation failed.');
  }
  return result.data;
}
