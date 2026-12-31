import type { FastifyInstance } from 'fastify';
import { ZodError } from 'zod';
import { ApplicationError, toSafeErrorResponse } from '../../../src/shared-kernel/errors.ts';

function isFastifyValidationError(error: unknown): boolean {
  return typeof error === 'object' && error !== null && 'validation' in error;
}

function statusFor(error: unknown): number {
  if (error instanceof ApplicationError) {
    switch (error.code) {
      case 'VALIDATION_FAILED': return 400;
      case 'NOT_FOUND': return 404;
      case 'FORBIDDEN': return 403;
      case 'CONFLICT_STATE':
      case 'IDEMPOTENCY_MISMATCH': return 409;
      case 'RATE_LIMITED': return 429;
      case 'INTERNAL': return 500;
    }
  }
  if (error instanceof ZodError || isFastifyValidationError(error)) return 400;
  return 500;
}

export function registerApiErrorHandler(app: FastifyInstance): void {
  app.setErrorHandler((error, request, reply) => {
    const statusCode = statusFor(error);
    if (statusCode >= 500) {
      const errorType = error instanceof Error ? error.name : 'UnknownError';
      request.log.error({ errorType }, 'API request failed');
    }
    const safe = error instanceof ZodError || isFastifyValidationError(error)
      ? { code: 'VALIDATION_FAILED' as const, message: 'Request validation failed.' }
      : toSafeErrorResponse(error);
    return reply.code(statusCode).send(safe);
  });

  app.setNotFoundHandler((_request, reply) => {
    return reply.code(404).send({ code: 'NOT_FOUND', message: 'Route not found.' });
  });
}
