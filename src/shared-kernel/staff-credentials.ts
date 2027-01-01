import { ApplicationError } from './errors.ts';

/** Account states recognized by the staff credential boundary. */
export type StaffAccountStatus = 'ACTIVE' | 'SUSPENDED' | 'DISABLED';

export type StaffLoginIdentifier =
  | { readonly type: 'EMAIL'; readonly value: string }
  | { readonly type: 'PHONE'; readonly value: string };

/** Minimal authoritative credential record; never expose its password hash to callers. */
export interface StaffCredentialRecord {
  readonly accountId: string;
  readonly status: StaffAccountStatus;
  readonly passwordHash: string;
  readonly credentialVersion: number;
}

/** Repository lookups must use database-enforced uniqueness for normalized identifiers. */
export interface StaffCredentialRepository {
  findByEmail(normalizedEmail: string): Promise<StaffCredentialRecord | null>;
  findByPhone(normalizedPhoneE164: string): Promise<StaffCredentialRecord | null>;
}

/** Production implementation must verify Argon2id hashes and reject malformed encodings safely. */
export interface StaffPasswordHashVerifier {
  verify(password: string, encodedHash: string): Promise<boolean>;
}

export interface StaffCredentialAuthenticatorDependencies {
  readonly repository: StaffCredentialRepository;
  readonly passwords: StaffPasswordHashVerifier;
  /** A valid Argon2id hash used for dummy verification when an identifier is unknown. */
  readonly dummyPasswordHash: string;
}

export interface StaffCredentialAuthenticationInput {
  /** Email or international phone number. Password is never trimmed or normalized. */
  readonly identifier: string;
  readonly password: string;
}

export interface VerifiedStaffCredential {
  readonly accountId: string;
  readonly credentialVersion: number;
}

const INTERNAL_FAILURE = 'Authentication is temporarily unavailable.';

/**
 * Normalizes email according to this product's case-insensitive login policy.
 * This is syntax/normalization only; mailbox ownership must be verified separately.
 */
export function normalizeStaffEmail(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const email = value.trim().toLowerCase();
  if (
    email.length === 0 || email.length > 254 || /\s/.test(email) ||
    /[^\x21-\x7e]/.test(email)
  ) return null;

  const at = email.indexOf('@');
  if (at <= 0 || at !== email.lastIndexOf('@') || at === email.length - 1) return null;
  const local = email.slice(0, at);
  const domain = email.slice(at + 1);
  if (
    local.length > 64 || local.startsWith('.') || local.endsWith('.') || local.includes('..') ||
    !/^[a-z0-9!#$%&'*+/=?^_`{|}~.-]+$/.test(local) ||
    domain.length > 253 || !domain.includes('.') || domain.startsWith('.') || domain.endsWith('.') ||
    domain.split('.').some((label) => label.length === 0 || label.length > 63 ||
      !/^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/.test(label))
  ) return null;
  return email;
}

/**
 * Normalizes a phone number to E.164. A country code is mandatory; no locale or
 * default country is inferred. Formatting spaces, parentheses, dots and hyphens
 * are accepted and removed.
 */
export function normalizeStaffPhone(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const input = value.trim();
  if (!input.startsWith('+')) return null;

  const body = input.slice(1);
  if (!/^[0-9 ().-]+$/.test(body)) return null;

  // Parentheses are optional formatting, but if present they must be one
  // balanced, non-empty pair containing digits only.
  const openCount = (body.match(/\(/g) ?? []).length;
  const closeCount = (body.match(/\)/g) ?? []).length;
  if (openCount !== closeCount || openCount > 1) return null;
  if (openCount === 1) {
    const open = body.indexOf('(');
    const close = body.indexOf(')');
    if (open < 0 || close <= open + 1) return null;
    const group = body.slice(open + 1, close);
    if (!/^[0-9]+$/.test(group)) return null;
  }

  const withoutParentheses = body.replace(/[()]/g, '');
  // Reject leading, trailing, or repeated separators instead of silently
  // repairing malformed input into a different phone number.
  if (!/^[0-9]+(?:[ .-][0-9]+)*$/.test(withoutParentheses)) return null;

  const normalized = `+${withoutParentheses.replace(/[ .-]/g, '')}`;
  if (!/^\+[1-9][0-9]{7,14}$/.test(normalized)) return null;
  return normalized;
}

/** Classifies and normalizes a login identifier without guessing a phone country code. */
export function normalizeStaffLoginIdentifier(value: unknown): StaffLoginIdentifier | null {
  if (typeof value !== 'string') return null;
  if (value.includes('@')) {
    const email = normalizeStaffEmail(value);
    return email === null ? null : Object.freeze({ type: 'EMAIL', value: email });
  }
  const phone = normalizeStaffPhone(value);
  return phone === null ? null : Object.freeze({ type: 'PHONE', value: phone });
}

function isCredentialRecord(value: unknown): value is StaffCredentialRecord {
  if (value === null || typeof value !== 'object') return false;
  const record = value as Partial<StaffCredentialRecord>;
  return typeof record.accountId === 'string' && record.accountId.trim().length > 0 &&
    (record.status === 'ACTIVE' || record.status === 'SUSPENDED' || record.status === 'DISABLED') &&
    typeof record.passwordHash === 'string' && record.passwordHash.length > 0 &&
    Number.isSafeInteger(record.credentialVersion) && (record.credentialVersion ?? 0) >= 1;
}

/**
 * Creates a fail-closed credential authenticator. It verifies a password even
 * for unknown identifiers using the configured dummy hash to reduce obvious
 * account-enumeration timing differences. It does not create sessions, verify
 * email/phone ownership, or replace the identity-context resolver.
 */
export function createStaffCredentialAuthenticator(
  dependencies: StaffCredentialAuthenticatorDependencies,
) {
  if (typeof dependencies.dummyPasswordHash !== 'string' || dependencies.dummyPasswordHash.length === 0) {
    throw new TypeError('A dummy password hash is required.');
  }

  return Object.freeze({
    async authenticate(
      input: StaffCredentialAuthenticationInput,
    ): Promise<VerifiedStaffCredential | null> {
      if (
        input === null || typeof input !== 'object' ||
        typeof input.identifier !== 'string' || typeof input.password !== 'string' ||
        input.password.length === 0 || input.password.length > 1024
      ) return null;

      const identifier = normalizeStaffLoginIdentifier(input.identifier);
      if (identifier === null) return null;

      try {
        const record = identifier.type === 'EMAIL'
          ? await dependencies.repository.findByEmail(identifier.value)
          : await dependencies.repository.findByPhone(identifier.value);

        const encodedHash = isCredentialRecord(record)
          ? record.passwordHash
          : dependencies.dummyPasswordHash;
        const passwordMatches = await dependencies.passwords.verify(input.password, encodedHash);

        if (
          !passwordMatches || !isCredentialRecord(record) || record.status !== 'ACTIVE'
        ) return null;

        return Object.freeze({
          accountId: record.accountId,
          credentialVersion: record.credentialVersion,
        });
      } catch (unexpected) {
        // Do not reveal repository, password-hash, or infrastructure details.
        throw new ApplicationError('INTERNAL', INTERNAL_FAILURE);
      }
    },
  });
}
