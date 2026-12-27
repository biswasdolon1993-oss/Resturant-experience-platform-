import assert from "node:assert/strict";
import test from "node:test";

import {
  ApplicationError,
  ERROR_CODES,
  type ApplicationErrorOptions,
  type ErrorCode,
} from "./errors.ts";

const EXPECTED_CODES = [
  "VALIDATION_FAILED",
  "NOT_FOUND",
  "FORBIDDEN",
  "CONFLICT_STATE",
  "IDEMPOTENCY_MISMATCH",
  "RATE_LIMITED",
  "INTERNAL",
] as const;

test("exports the stable error codes from the architecture contract", () => {
  assert.deepEqual(ERROR_CODES, EXPECTED_CODES);
});

test("error code list is immutable", () => {
  assert.equal(Object.isFrozen(ERROR_CODES), true);
});

test("ErrorCode is derived from the exported code list", () => {
  const code: ErrorCode = "NOT_FOUND";
  assert.equal(ERROR_CODES.includes(code), true);
});

test("constructs an application error with its stable code", () => {
  const error = new ApplicationError("FORBIDDEN", "Action not permitted.");

  assert.ok(error instanceof Error);
  assert.ok(error instanceof ApplicationError);
  assert.equal(error.name, "ApplicationError");
  assert.equal(error.code, "FORBIDDEN");
  assert.equal(error.message, "Action not permitted.");
});

test("uses the supplied safe message as the Error message", () => {
  const error = new ApplicationError("NOT_FOUND", "Resource not found.");

  assert.equal(error.message, "Resource not found.");
});

test("preserves opaque details without defining their schema", () => {
  const details = [{ field: "quantity", issue: "out of range" }];
  const options: ApplicationErrorOptions = { details };
  const error = new ApplicationError("VALIDATION_FAILED", "Invalid input.", options);

  assert.equal(error.details, details);
});

test("details are undefined when omitted", () => {
  const error = new ApplicationError("INTERNAL", "Request failed.");

  assert.equal(error.details, undefined);
});

test("does not require details for any error code", () => {
  for (const code of ERROR_CODES) {
    const error = new ApplicationError(code, "Safe message.");
    assert.equal(error.code, code);
    assert.equal(error.details, undefined);
  }
});

test("does not add a custom JSON serializer that exposes stack or details", () => {
  const error = new ApplicationError("INTERNAL", "Request failed.", {
    details: { internalQuery: "SELECT * FROM secrets" },
  });

  assert.equal(Object.hasOwn(error, "toJSON"), false);
});

test("keeps the original message separate from the stable code", () => {
  const error = new ApplicationError("CONFLICT_STATE", "State changed; refresh.");

  assert.equal(error.code, "CONFLICT_STATE");
  assert.equal(error.message, "State changed; refresh.");
});

test("supports standard Error cause options without changing the public contract", () => {
  const cause = new Error("database driver detail");
  const error = new ApplicationError(
    "INTERNAL",
    "Request failed.",
    { cause } as ApplicationErrorOptions & ErrorOptions,
  );

  assert.equal(error.cause, cause);
  assert.equal(error.message, "Request failed.");
});

test("does not mutate the caller's options object", () => {
  const options = Object.freeze({ details: { field: "name" } });
  const error = new ApplicationError("VALIDATION_FAILED", "Invalid input.", options);

  assert.equal(error.details, options.details);
});

test("keeps error instances distinct", () => {
  const first = new ApplicationError("NOT_FOUND", "Not found.");
  const second = new ApplicationError("NOT_FOUND", "Not found.");

  assert.notEqual(first, second);
});

test("retains normal Error stack support for internal diagnostics", () => {
  const error = new ApplicationError("INTERNAL", "Request failed.");

  assert.equal(typeof error.stack, "string");
  assert.ok(error.stack?.includes("ApplicationError"));
});

test("does not expose a permission or actor field on the error contract", () => {
  const error = new ApplicationError("FORBIDDEN", "Action not permitted.");

  assert.equal("role" in error, false);
  assert.equal("permissions" in error, false);
  assert.equal("actor" in error, false);
});

test("unknown codes are rejected by TypeScript's public type", () => {
  // @ts-expect-error Unknown values are not members of ErrorCode.
  const invalid: ErrorCode = "DATABASE_PASSWORD_LEAK";
  assert.equal(invalid, "DATABASE_PASSWORD_LEAK");
});

test("the code collection contains no wildcard or catch-all code", () => {
  assert.equal(ERROR_CODES.includes("*" as ErrorCode), false);
  assert.equal(ERROR_CODES.includes("UNKNOWN" as ErrorCode), false);
});
