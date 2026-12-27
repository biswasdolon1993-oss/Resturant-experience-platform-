/**
 * Stable application error contract.
 *
 * `details` is internal-only until its safe field-level schema is decided.
 * Client responses must use `toSafeErrorResponse`; neither details nor stack
 * data is included in the public projection or JSON serialization.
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

export interface SafeErrorResponse {
  readonly code: ErrorCode;
  readonly message: string;
}

const GENERIC_INTERNAL_MESSAGE = "An internal error occurred.";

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

  /** Safe fallback for accidental JSON serialization; transport should still project explicitly. */
  toJSON(): SafeErrorResponse {
    return { code: this.code, message: this.message };
  }
}

/**
 * Builds the only supported client-facing error shape.
 * Unknown errors are deliberately reduced to a generic INTERNAL response.
 */
export function toSafeErrorResponse(error: unknown): SafeErrorResponse {
  if (error instanceof ApplicationError) {
    return { code: error.code, message: error.message };
  }

  return { code: "INTERNAL", message: GENERIC_INTERNAL_MESSAGE };
}
