import { ApplicationError } from './errors.ts';
import type {
  StaffCredentialAuthenticationInput,
  VerifiedStaffCredential,
} from './staff-credentials.ts';
import type {
  CreatedStaffSession,
  ResolvedStaffSession,
} from './staff-sessions.ts';

/** Credential boundary used by the authentication/session integration. */
export interface StaffLoginCredentialAuthenticator {
  authenticate(input: StaffCredentialAuthenticationInput): Promise<VerifiedStaffCredential | null>;
}

/**
 * Session operations required by this integration. The production implementation
 * is the staff session service backed by an authoritative repository.
 */
export interface StaffLoginSessionManager {
  create(accountId: string, credentialVersion: number): Promise<CreatedStaffSession>;
  resolve(token: unknown): Promise<ResolvedStaffSession | null>;
  revoke(token: unknown): Promise<boolean>;
}

export interface StaffAuthenticationDependencies {
  readonly credentials: StaffLoginCredentialAuthenticator;
  readonly sessions: StaffLoginSessionManager;
}

/** Raw token is returned once to the HTTP transport for secure cookie delivery. */
export interface StaffLoginResult {
  readonly sessionId: string;
  readonly token: string;
  readonly idleExpiresAt: number;
  readonly absoluteExpiresAt: number;
}

const LOGIN_FAILURE = 'Authentication is temporarily unavailable.';
const VERIFY_FAILURE = 'The request could not be authenticated.';
const LOGOUT_FAILURE = 'The session could not be ended safely.';
const TOKEN_PATTERN = /^[A-Za-z0-9_-]{43}$/;

function identifier(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0;
}

function validCredential(value: unknown): value is VerifiedStaffCredential {
  if (value === null || typeof value !== 'object') return false;
  const candidate = value as Partial<VerifiedStaffCredential>;
  return identifier(candidate.accountId) &&
    Number.isSafeInteger(candidate.credentialVersion) &&
    (candidate.credentialVersion ?? 0) > 0;
}

function validCreatedSession(value: unknown): value is CreatedStaffSession {
  if (value === null || typeof value !== 'object') return false;
  const candidate = value as Partial<CreatedStaffSession>;
  return identifier(candidate.sessionId) &&
    typeof candidate.token === 'string' && TOKEN_PATTERN.test(candidate.token) &&
    Number.isSafeInteger(candidate.idleExpiresAt) && (candidate.idleExpiresAt ?? -1) >= 0 &&
    Number.isSafeInteger(candidate.absoluteExpiresAt) && (candidate.absoluteExpiresAt ?? -1) >= 0 &&
    (candidate.idleExpiresAt ?? 0) <= (candidate.absoluteExpiresAt ?? 0);
}

function validResolvedSession(value: unknown): value is ResolvedStaffSession {
  if (value === null || typeof value !== 'object') return false;
  const candidate = value as Partial<ResolvedStaffSession>;
  return identifier(candidate.sessionId) &&
    identifier(candidate.accountId) &&
    Number.isSafeInteger(candidate.credentialVersion) &&
    (candidate.credentialVersion ?? 0) > 0 &&
    Number.isSafeInteger(candidate.idleExpiresAt) && (candidate.idleExpiresAt ?? -1) >= 0 &&
    Number.isSafeInteger(candidate.absoluteExpiresAt) && (candidate.absoluteExpiresAt ?? -1) >= 0 &&
    (candidate.idleExpiresAt ?? 0) <= (candidate.absoluteExpiresAt ?? 0);
}

/**
 * Connects verified password credentials to opaque server-managed sessions.
 *
 * login() returns the raw session token exactly once for the transport to place
 * in a Secure/HttpOnly cookie. Callers must never log or persist that raw token.
 * verify() is structurally compatible with StaffCredentialVerifier used by the
 * identity-context resolver. Cookie, CSRF and HTTP lifecycle controls are outside
 * this service and must be implemented by the transport boundary.
 */
export function createStaffAuthenticationService(
  dependencies: StaffAuthenticationDependencies,
) {
  return Object.freeze({
    async login(
      input: StaffCredentialAuthenticationInput,
    ): Promise<StaffLoginResult | null> {
      if (
        input === null || typeof input !== 'object' ||
        typeof input.identifier !== 'string' || typeof input.password !== 'string'
      ) return null;

      let credential: VerifiedStaffCredential | null;
      try {
        credential = await dependencies.credentials.authenticate(input);
      } catch (error) {
        if (error instanceof ApplicationError) throw error;
        throw new ApplicationError('INTERNAL', LOGIN_FAILURE);
      }
      if (credential === null) return null;
      if (!validCredential(credential)) {
        throw new ApplicationError('INTERNAL', LOGIN_FAILURE);
      }

      let session: CreatedStaffSession;
      try {
        session = await dependencies.sessions.create(
          credential.accountId,
          credential.credentialVersion,
        );
      } catch {
        throw new ApplicationError('INTERNAL', LOGIN_FAILURE);
      }

      if (!validCreatedSession(session)) {
        throw new ApplicationError('INTERNAL', LOGIN_FAILURE);
      }

      return Object.freeze({
        sessionId: session.sessionId,
        token: session.token,
        idleExpiresAt: session.idleExpiresAt,
        absoluteExpiresAt: session.absoluteExpiresAt,
      });
    },

    /** Resolves an opaque token to the principal shape expected by the identity resolver. */
    async verify(credential: string): Promise<{
      readonly accountId: string;
      readonly sessionId: string;
    } | null> {
      if (typeof credential !== 'string' || !TOKEN_PATTERN.test(credential)) return null;

      let session: ResolvedStaffSession | null;
      try {
        session = await dependencies.sessions.resolve(credential);
      } catch {
        throw new ApplicationError('INTERNAL', VERIFY_FAILURE);
      }

      if (session === null) return null;
      if (!validResolvedSession(session)) {
        throw new ApplicationError('INTERNAL', VERIFY_FAILURE);
      }

      return Object.freeze({
        accountId: session.accountId,
        sessionId: session.sessionId,
      });
    },

    /** Revokes only the presented session; other devices remain signed in. */
    async logout(credential: unknown): Promise<boolean> {
      if (typeof credential !== 'string' || !TOKEN_PATTERN.test(credential)) return false;

      try {
        const revoked = await dependencies.sessions.revoke(credential);
        if (typeof revoked !== 'boolean') {
          throw new ApplicationError('INTERNAL', LOGOUT_FAILURE);
        }
        return revoked;
      } catch (error) {
        if (error instanceof ApplicationError) throw error;
        throw new ApplicationError('INTERNAL', LOGOUT_FAILURE);
      }
    },
  });
}
