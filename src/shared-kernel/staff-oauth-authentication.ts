import { ApplicationError } from './errors.ts';
import type { CreatedStaffSession } from './staff-sessions.ts';

export interface StaffOAuthIdentityRepository {
  findActiveAccount(provider: 'GOOGLE' | 'APPLE', subject: string): Promise<{
    readonly tenantId: string;
    readonly accountId: string;
    readonly credentialVersion: number;
  } | null>;
}
export interface StaffOAuthSessionManager {
  create(accountId: string, credentialVersion: number): Promise<CreatedStaffSession>;
}
export interface StaffOAuthLoginResult {
  readonly accountId: string;
  readonly sessionId: string;
  readonly token: string;
  readonly idleExpiresAt: number;
  readonly absoluteExpiresAt: number;
}

/** Converts a verified provider subject into a normal Vyora staff session, never a new account. */
export function createStaffOAuthAuthentication(dependencies: {
  readonly identities: StaffOAuthIdentityRepository;
  readonly sessions: StaffOAuthSessionManager;
}) {
  return Object.freeze({
    async login(provider: 'GOOGLE' | 'APPLE', subject: string): Promise<StaffOAuthLoginResult | null> {
      if ((provider !== 'GOOGLE' && provider !== 'APPLE') ||
          typeof subject !== 'string' || subject.trim().length === 0 || subject.length > 255) return null;
      let identity: Awaited<ReturnType<StaffOAuthIdentityRepository['findActiveAccount']>>;
      try {
        identity = await dependencies.identities.findActiveAccount(provider, subject);
      } catch {
        throw new ApplicationError('INTERNAL', 'Social sign-in is temporarily unavailable.');
      }
      if (!identity) return null;
      if (!identity.tenantId || !identity.accountId || !Number.isSafeInteger(identity.credentialVersion) || identity.credentialVersion < 1) {
        throw new ApplicationError('INTERNAL', 'Social sign-in is temporarily unavailable.');
      }
      let session: CreatedStaffSession;
      try {
        session = await dependencies.sessions.create(identity.accountId, identity.credentialVersion);
      } catch {
        throw new ApplicationError('INTERNAL', 'Social sign-in is temporarily unavailable.');
      }
      if (!session || !session.sessionId || !/^[A-Za-z0-9_-]{43}$/.test(session.token) ||
          !Number.isSafeInteger(session.idleExpiresAt) || !Number.isSafeInteger(session.absoluteExpiresAt) ||
          session.idleExpiresAt > session.absoluteExpiresAt) {
        throw new ApplicationError('INTERNAL', 'Social sign-in is temporarily unavailable.');
      }
      return Object.freeze({
        accountId: identity.accountId,
        sessionId: session.sessionId,
        token: session.token,
        idleExpiresAt: session.idleExpiresAt,
        absoluteExpiresAt: session.absoluteExpiresAt,
      });
    },
  });
}
