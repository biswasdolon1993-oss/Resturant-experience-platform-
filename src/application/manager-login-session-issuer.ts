import type { ManagerLoginSessionIssuer } from './manager-login-service.ts';

export interface StaffSessionCreator {
  create(accountId: string, credentialVersion: number): Promise<{
    readonly sessionId: string;
    readonly token: string;
    readonly idleExpiresAt: number;
    readonly absoluteExpiresAt: number;
  }>;
}

/**
 * Bridges the canonical staff-session service into Manager authentication.
 * Token hashing, expiry policy, persistence and account-version checks remain
 * owned by the shared staff-session implementation.
 */
export function createManagerLoginSessionIssuer(
  staffSessions: StaffSessionCreator,
): ManagerLoginSessionIssuer {
  return Object.freeze({
    async create(input) {
      return staffSessions.create(input.accountId, input.credentialVersion);
    },
  });
}
