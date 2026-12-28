import { createHmac, randomUUID, timingSafeEqual } from 'node:crypto';

const TOKEN_HEADER = Object.freeze({ alg: 'HS256', typ: 'GST', v: 1 });
const DEFAULT_TTL_MS = 5 * 60 * 1000;
const MAX_TTL_MS = 15 * 60 * 1000;
const CLOCK_SKEW_MS = 30 * 1000;
const MAX_IDENTIFIER_LENGTH = 200;
const BASE64URL_PATTERN = /^[A-Za-z0-9_-]+$/;

export interface GuestSessionTokenInput {
  readonly tenantId: string;
  readonly outletId: string;
  readonly serviceUnitId: string;
  readonly serviceUnitSessionId: string;
  readonly ttlMs?: number;
}

export interface GuestSessionTokenClaims {
  readonly version: 1;
  readonly tenantId: string;
  readonly outletId: string;
  readonly serviceUnitId: string;
  readonly serviceUnitSessionId: string;
  readonly issuedAt: number;
  readonly expiresAt: number;
  readonly tokenId: string;
}

export interface GuestSessionTokenExpectation {
  readonly tenantId: string;
  readonly outletId: string;
  readonly serviceUnitId: string;
  readonly serviceUnitSessionId: string;
}

/**
 * The secret must be supplied by the server's secret-management boundary.
 * Use at least 32 bytes of cryptographically random key material.
 * This module never reads environment variables or stores signing keys.
 */
function signingKey(secret: string | Uint8Array): Buffer {
  let key: Buffer;
  if (typeof secret === 'string') {
    key = Buffer.from(secret, 'utf8');
  } else if (secret instanceof Uint8Array) {
    key = Buffer.from(secret);
  } else {
    throw new TypeError('A signing secret is required.');
  }
  if (key.length < 32) {
    throw new TypeError('The signing secret must contain at least 32 bytes.');
  }
  return key;
}

function identifier(value: unknown): value is string {
  return typeof value === 'string' &&
    value.length > 0 &&
    value.length <= MAX_IDENTIFIER_LENGTH &&
    value.trim() === value;
}

function encode(value: string | Buffer): string {
  return Buffer.from(value).toString('base64url');
}

function decodeCanonical(value: string): Buffer | null {
  if (!BASE64URL_PATTERN.test(value)) return null;
  try {
    const decoded = Buffer.from(value, 'base64url');
    return encode(decoded) === value ? decoded : null;
  } catch {
    return null;
  }
}

function signature(key: Buffer, header: string, payload: string): Buffer {
  return createHmac('sha256', key).update(header + '.' + payload, 'utf8').digest();
}

function isClaims(value: unknown): value is GuestSessionTokenClaims {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false;
  const claims = value as Record<string, unknown>;
  const keys = Object.keys(claims).sort();
  const expected = [
    'expiresAt', 'issuedAt', 'outletId', 'serviceUnitId',
    'serviceUnitSessionId', 'tenantId', 'tokenId', 'version',
  ].sort();
  if (keys.length !== expected.length || keys.some((key, index) => key !== expected[index])) return false;
  return claims.version === 1 &&
    identifier(claims.tenantId) &&
    identifier(claims.outletId) &&
    identifier(claims.serviceUnitId) &&
    identifier(claims.serviceUnitSessionId) &&
    identifier(claims.tokenId) &&
    Number.isSafeInteger(claims.issuedAt) &&
    Number.isSafeInteger(claims.expiresAt) &&
    (claims.expiresAt as number) > (claims.issuedAt as number) &&
    (claims.expiresAt as number) - (claims.issuedAt as number) <= MAX_TTL_MS;
}

/** Creates a compact HS256 token bound to one tenant, outlet, table and guest session. */
export function createGuestSessionToken(
  input: GuestSessionTokenInput,
  secret: string | Uint8Array,
  nowMs: number = Date.now(),
): string {
  const key = signingKey(secret);
  if (
    !input ||
    !identifier(input.tenantId) ||
    !identifier(input.outletId) ||
    !identifier(input.serviceUnitId) ||
    !identifier(input.serviceUnitSessionId)
  ) {
    throw new TypeError('Guest session token binding is invalid.');
  }
  const ttlMs = input.ttlMs ?? DEFAULT_TTL_MS;
  if (!Number.isSafeInteger(nowMs) || nowMs < 0) {
    throw new TypeError('Token issue time is invalid.');
  }
  if (!Number.isSafeInteger(ttlMs) || ttlMs < 1 || ttlMs > MAX_TTL_MS) {
    throw new TypeError('Token lifetime must be between 1 millisecond and 15 minutes.');
  }
  if (!Number.isSafeInteger(nowMs + ttlMs)) {
    throw new TypeError('Token expiry time is invalid.');
  }

  const claims: GuestSessionTokenClaims = Object.freeze({
    version: 1,
    tenantId: input.tenantId,
    outletId: input.outletId,
    serviceUnitId: input.serviceUnitId,
    serviceUnitSessionId: input.serviceUnitSessionId,
    issuedAt: nowMs,
    expiresAt: nowMs + ttlMs,
    tokenId: randomUUID(),
  });
  const header = encode(JSON.stringify(TOKEN_HEADER));
  const payload = encode(JSON.stringify(claims));
  const signed = header + '.' + payload;
  return signed + '.' + signature(key, header, payload).toString('base64url');
}

/**
 * Verifies token format, HS256 signature, time bounds and optional trusted
 * request binding. Returns null for every invalid token. It does not query
 * persistence: callers must separately confirm the QR credential is ACTIVE
 * and the referenced guest session remains OPEN before authorizing a request.
 */
export function verifyGuestSessionToken(
  token: string,
  secret: string | Uint8Array,
  expected?: GuestSessionTokenExpectation,
  nowMs: number = Date.now(),
): GuestSessionTokenClaims | null {
  const key = signingKey(secret);
  if (typeof token !== 'string' || token.length > 4096 || !Number.isSafeInteger(nowMs) || nowMs < 0) {
    return null;
  }
  const parts = token.split('.');
  if (parts.length !== 3) return null;
  const [headerPart, payloadPart, signaturePart] = parts;
  if (!headerPart || !payloadPart || !signaturePart) return null;

  const headerBytes = decodeCanonical(headerPart);
  const payloadBytes = decodeCanonical(payloadPart);
  const suppliedSignature = decodeCanonical(signaturePart);
  if (!headerBytes || !payloadBytes || !suppliedSignature || suppliedSignature.length !== 32) return null;

  let header: unknown;
  let parsedClaims: unknown;
  try {
    header = JSON.parse(headerBytes.toString('utf8'));
    parsedClaims = JSON.parse(payloadBytes.toString('utf8'));
  } catch {
    return null;
  }
  if (
    typeof header !== 'object' ||
    header === null ||
    JSON.stringify(header) !== JSON.stringify(TOKEN_HEADER) ||
    !isClaims(parsedClaims)
  ) return null;

  const expectedSignature = signature(key, headerPart, payloadPart);
  if (!timingSafeEqual(expectedSignature, suppliedSignature)) return null;

  const claims = parsedClaims;
  if (
    claims.issuedAt > nowMs + CLOCK_SKEW_MS ||
    claims.expiresAt <= nowMs
  ) return null;

  if (expected && (
    !identifier(expected.tenantId) ||
    !identifier(expected.outletId) ||
    !identifier(expected.serviceUnitId) ||
    !identifier(expected.serviceUnitSessionId) ||
    claims.tenantId !== expected.tenantId ||
    claims.outletId !== expected.outletId ||
    claims.serviceUnitId !== expected.serviceUnitId ||
    claims.serviceUnitSessionId !== expected.serviceUnitSessionId
  )) return null;

  return Object.freeze({ ...claims });
}
