/**
 * Stable application error contract.
 *
 * The transport layer is responsible for converting these errors into
 * safe client responses. Do not serialize Error.stack or internal causes.
 *
 * The shape and allowed contents of field-level details remain open
 * architecture decisions; details are carried opaquely for now.
 */

export const ERROR_CODES = Object.freeze([
  "VALIDATION_FAILED",
  "NOT_FOUND",
  "FORBIDDEN",
  "CONFLICT_STATE",
  "IDEMPOTENCY_MISMATCH",
  "RATE_LIMITED",
  "INTERNAL",
] as const);

export type ErrorCode = (typeof ERROR_CODES)[number];

export interface ApplicationErrorOptions {
  readonly details?: unknown;
}

export class ApplicationError extends Error {
  readonly code: ErrorCode;
  readonly details: unknown;

  constructor(
    code: ErrorCode,
    safeMessage: string,
    options: ApplicationErrorOptions = {},
  ) {
    super(safeMessage);
    this.name = "ApplicationError";
    this.code = code;
    this.details = options.details;
  }
}
