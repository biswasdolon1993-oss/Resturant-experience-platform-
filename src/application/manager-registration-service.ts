import { createHash, createHmac, randomBytes, randomInt } from 'node:crypto';
import { ApplicationError } from '../shared-kernel/errors.ts';
import { hasPermission } from '../shared-kernel/permissions.ts';
import type { StaffIdRegistryCrypto } from '../staff-identity/staff-id-registry.ts';

const INVITATION_TTL_MS = 7 * 24 * 60 * 60 * 1000;
const OTP_TTL_MS = 10 * 60 * 1000;
const OTP_RESEND_MS = 45 * 1000;
const MAX_OTP_ATTEMPTS = 5;

export interface ManagerRegistrationOwner {
  readonly accountId: string;
  readonly tenantId: string;
  readonly outletId: string;
  readonly role: string;
}

export interface ManagerRegistrationInvitation {
  readonly invitationId: string;
  readonly registryId: string;
  readonly registryActivationSecretHash: string;
  readonly registryStatus: 'ISSUED' | 'DISTRIBUTED' | 'REDEEMED' | 'REVOKED' | 'EXPIRED';
  readonly registryExpiresAt: Date;
  readonly tenantId: string;
  readonly outletId: string;
  readonly managerId: string;
  readonly authorizedEmail: string;
  readonly status: 'ISSUED' | 'OTP_SENT' | 'EMAIL_VERIFIED' | 'WEBAUTHN_VERIFIED' | 'REDEEMED' | 'REVOKED' | 'EXPIRED';
  readonly expiresAt: Date;
  readonly fullName: string | null;
  readonly otpExpiresAt: Date | null;
  readonly otpLastSentAt: Date | null;
  readonly otpFailedAttempts: number;
  readonly emailVerifiedAt: Date | null;
  readonly webauthnChallenge: string | null;
  readonly webauthnChallengeExpiresAt: Date | null;
  readonly webauthnVerifiedAt: Date | null;
}

export interface ManagerRegistrationRepository {
  issueInvitation(input: {
    readonly registryId: string;
    readonly tenantId: string;
    readonly outletId: string;
    readonly issuedByAccountId: string;
    readonly tokenHash: string;
    readonly identifierFingerprint: string;
    readonly fingerprintKeyVersion: number;
    readonly activationSecretHash: string;
    readonly managerId: string;
    readonly authorizedEmail: string;
    readonly expiresAt: Date;
  }): Promise<void>;
  findByTokenHash(tokenHash: string): Promise<ManagerRegistrationInvitation | null>;
  setFullNameAndOtp(input: {
    readonly invitationId: string;
    readonly fullName: string;
    readonly otpHash: string;
    readonly otpExpiresAt: Date;
    readonly sentAt: Date;
    readonly resendAfter: Date;
  }): Promise<boolean>;
  verifyOtpAtomically(input: {
    readonly invitationId: string;
    readonly candidateOtpHash: string;
    readonly at: Date;
    readonly maxAttempts: number;
  }): Promise<boolean>;
  saveWebAuthnChallenge(input: {
    readonly invitationId: string;
    readonly challenge: string;
    readonly expiresAt: Date;
    readonly at: Date;
  }): Promise<boolean>;
  markWebAuthnVerified(input: {
    readonly invitationId: string;
    readonly expectedChallenge: string;
    readonly credentialId: string;
    readonly publicKey: Uint8Array;
    readonly signCount: number;
    readonly transports: readonly string[];
    readonly at: Date;
  }): Promise<boolean>;
  completeRegistration(input: {
    readonly invitationId: string;
    readonly pinHash: string;
    readonly at: Date;
  }): Promise<{ readonly accountId: string; readonly managerId: string } | null>;
}

export interface ManagerRegistrationMailer {
  sendVerificationOtp(input: {
    readonly toEmail: string;
    readonly fullName: string;
    readonly managerId: string;
    readonly otpCode: string;
    readonly expiresInMinutes: number;
  }): Promise<void>;
}

export interface ManagerPinHasher {
  hash(pin: string): Promise<string>;
}

export interface ManagerWebAuthn {
  issueRegistrationOptions(input: {
    readonly managerId: string;
    readonly fullName: string;
    readonly email: string;
    readonly challenge: string;
  }): Promise<unknown>;
  verifyRegistration(input: {
    readonly response: unknown;
    readonly expectedChallenge: string;
    readonly challengeExpiresAt: Date;
  }): Promise<{
    readonly credentialId: string;
    readonly publicKey: Uint8Array;
    readonly signCount: number;
    readonly transports: readonly string[];
    readonly userVerified: true;
  }>;
}

export interface ManagerRegistrationDependencies {
  readonly repository: ManagerRegistrationRepository;
  readonly mailer: ManagerRegistrationMailer;
  readonly pinHasher: ManagerPinHasher;
  readonly webauthn: ManagerWebAuthn;
  /** Independent server secret used to HMAC low-entropy OTPs. */
  readonly otpPepper: string;
  readonly registryCrypto: StaffIdRegistryCrypto;
  readonly fingerprintKeyVersion: number;
  readonly now?: () => Date;
}

function normalizeEmail(value: unknown): string {
  if (typeof value !== 'string') throw new ApplicationError('VALIDATION_FAILED', 'A valid email address is required.');
  const email = value.trim().toLowerCase();
  if (email.length > 254 || !/^[^\s@<>]+@[^\s@<>]+\.[^\s@<>]+$/.test(email)) {
    throw new ApplicationError('VALIDATION_FAILED', 'A valid email address is required.');
  }
  return email;
}

function normalizeName(value: unknown): string {
  if (typeof value !== 'string') throw new ApplicationError('VALIDATION_FAILED', 'Manager name is required.');
  const name = value.trim().replace(/\s+/g, ' ');
  if (name.length < 2 || name.length > 120) throw new ApplicationError('VALIDATION_FAILED', 'Manager name must contain 2 to 120 characters.');
  return name;
}

function validateToken(value: unknown): string {
  if (typeof value !== 'string' || !/^[A-Za-z0-9_-]{32}$/.test(value)) {
    throw new ApplicationError('NOT_FOUND', 'Manager invitation is invalid or unavailable.');
  }
  return value;
}

function validatePin(value: unknown): string {
  if (typeof value !== 'string' || !/^\d{4,6}$/.test(value)) {
    throw new ApplicationError('VALIDATION_FAILED', 'Vyora PIN must contain 4 to 6 digits.');
  }
  return value;
}

function tokenDigest(token: string): string {
  return createHash('sha256').update(token, 'utf8').digest('hex');
}

function maskEmail(email: string): string {
  const [local, domain] = email.split('@');
  const visible = local.length <= 2 ? local.slice(0, 1) : local.slice(0, 2);
  return visible + '•••@' + domain;
}

export function createManagerRegistrationService(dependencies: ManagerRegistrationDependencies) {
  if (typeof dependencies.otpPepper !== 'string' || Buffer.byteLength(dependencies.otpPepper, 'utf8') < 32) {
    throw new TypeError('Manager registration OTP pepper must contain at least 32 bytes.');
  }
  const now = dependencies.now ?? (() => new Date());
  const otpDigest = (otp: string) => createHmac('sha256', dependencies.otpPepper).update(otp, 'utf8').digest('hex');

  async function requireInvitation(rawToken: unknown): Promise<{ token: string; invitation: ManagerRegistrationInvitation }> {
    const token = validateToken(rawToken);
    const invitation = await dependencies.repository.findByTokenHash(tokenDigest(token));
    if (!invitation || invitation.status === 'REVOKED' || invitation.status === 'REDEEMED' ||
        invitation.status === 'EXPIRED' || invitation.registryStatus === 'REVOKED' ||
        invitation.registryStatus === 'REDEEMED' || invitation.registryStatus === 'EXPIRED' ||
        !['ISSUED', 'DISTRIBUTED'].includes(invitation.registryStatus) ||
        invitation.expiresAt.getTime() <= now().getTime() || invitation.registryExpiresAt.getTime() <= now().getTime() ||
        !await dependencies.registryCrypto.verifyActivationSecret(token, invitation.registryActivationSecretHash)) {
      throw new ApplicationError('NOT_FOUND', 'Manager invitation is invalid, expired, or already used.');
    }
    return { token, invitation };
  }

  return Object.freeze({
    async issueInvitation(input: {
      readonly owner: ManagerRegistrationOwner;
      readonly authorizedEmail: string;
    }): Promise<{ readonly invitationToken: string; readonly managerId: string; readonly expiresAt: Date }> {
      if (!hasPermission(input.owner.role, 'staff:manage:managers')) {
        throw new ApplicationError('FORBIDDEN', 'Only an authorized Owner can issue Manager invitations.');
      }
      const email = normalizeEmail(input.authorizedEmail);
      const token = randomBytes(24).toString('base64url');
      const activationSecretHash = await dependencies.registryCrypto.hashActivationSecret(token);
      const managerId = 'VYR-MGR-' + randomInt(0, 0x100000000).toString(16).toUpperCase().padStart(8, '0');
      const issuedAt = now();
      const expiresAt = new Date(issuedAt.getTime() + INVITATION_TTL_MS);
      await dependencies.repository.issueInvitation({
        registryId: randomBytes(16).toString('hex').replace(/^(.{8})(.{4})(.{4})(.{4})(.{12})$/, '$1-$2-$3-$4-$5'),
        tenantId: input.owner.tenantId,
        outletId: input.owner.outletId,
        issuedByAccountId: input.owner.accountId,
        tokenHash: tokenDigest(token),
        identifierFingerprint: dependencies.registryCrypto.fingerprint({ tenantId: input.owner.tenantId, identifier: managerId }),
        fingerprintKeyVersion: dependencies.fingerprintKeyVersion,
        activationSecretHash,
        managerId,
        authorizedEmail: email,
        expiresAt,
      });
      return Object.freeze({ invitationToken: token, managerId, expiresAt });
    },

    async bootstrap(rawToken: unknown): Promise<{ readonly managerId: string; readonly authorizedEmailMasked: string }> {
      const { invitation } = await requireInvitation(rawToken);
      return Object.freeze({
        managerId: invitation.managerId,
        authorizedEmailMasked: maskEmail(invitation.authorizedEmail),
      });
    },

    async sendOtp(input: { readonly invitationToken: unknown; readonly fullName: unknown }): Promise<void> {
      const { invitation } = await requireInvitation(input.invitationToken);
      if (invitation.emailVerifiedAt) throw new ApplicationError('CONFLICT_STATE', 'Email has already been verified.');
      const fullName = normalizeName(input.fullName);
      const current = now();
      if (invitation.otpLastSentAt && current.getTime() < invitation.otpLastSentAt.getTime() + OTP_RESEND_MS) {
        throw new ApplicationError('RATE_LIMITED', 'Wait before requesting another verification code.');
      }
      if (invitation.otpFailedAttempts >= MAX_OTP_ATTEMPTS) {
        throw new ApplicationError('RATE_LIMITED', 'Verification attempts are exhausted. Contact the restaurant Owner.');
      }
      const otpCode = String(randomInt(0, 1_000_000)).padStart(6, '0');
      const otpExpiresAt = new Date(current.getTime() + OTP_TTL_MS);
      const saved = await dependencies.repository.setFullNameAndOtp({
        invitationId: invitation.invitationId,
        fullName,
        otpHash: otpDigest(otpCode),
        otpExpiresAt,
        sentAt: current,
        resendAfter: new Date(current.getTime() + OTP_RESEND_MS),
      });
      if (!saved) throw new ApplicationError('CONFLICT_STATE', 'Verification code cannot be issued for this invitation.');
      try {
        await dependencies.mailer.sendVerificationOtp({
          toEmail: invitation.authorizedEmail,
          fullName,
          managerId: invitation.managerId,
          otpCode,
          expiresInMinutes: OTP_TTL_MS / 60_000,
        });
      } catch {
        throw new ApplicationError('INTERNAL', 'Verification email could not be delivered. Try again later.');
      }
    },

    async verifyOtp(input: { readonly invitationToken: unknown; readonly otp: unknown }): Promise<void> {
      const { invitation } = await requireInvitation(input.invitationToken);
      if (invitation.emailVerifiedAt) return;
      if (typeof input.otp !== 'string' || !/^\d{6}$/.test(input.otp)) {
        throw new ApplicationError('VALIDATION_FAILED', 'Enter the 6-digit verification code.');
      }
      if (!invitation.otpExpiresAt || invitation.otpExpiresAt.getTime() <= now().getTime()) {
        throw new ApplicationError('CONFLICT_STATE', 'Verification code has expired. Request a new code.');
      }
      const verified = await dependencies.repository.verifyOtpAtomically({
        invitationId: invitation.invitationId,
        candidateOtpHash: otpDigest(input.otp),
        at: now(),
        maxAttempts: MAX_OTP_ATTEMPTS,
      });
      if (!verified) throw new ApplicationError('FORBIDDEN', 'Verification code is incorrect or no longer valid.');
    },

    async webauthnOptions(input: { readonly invitationToken: unknown }): Promise<{
      readonly registrationSessionId: string;
      readonly publicKey: unknown;
    }> {
      const { invitation } = await requireInvitation(input.invitationToken);
      if (!invitation.emailVerifiedAt || !invitation.fullName) {
        throw new ApplicationError('CONFLICT_STATE', 'Verify the authorized email before enrolling a passkey.');
      }
      const challenge = randomBytes(32).toString('base64url');
      const expiresAt = new Date(now().getTime() + 5 * 60_000);
      const saved = await dependencies.repository.saveWebAuthnChallenge({
        invitationId: invitation.invitationId, challenge, expiresAt, at: now(),
      });
      if (!saved) throw new ApplicationError('CONFLICT_STATE', 'Passkey enrollment cannot be started.');
      const publicKey = await dependencies.webauthn.issueRegistrationOptions({
        managerId: invitation.managerId,
        fullName: invitation.fullName,
        email: invitation.authorizedEmail,
        challenge,
      });
      return Object.freeze({ registrationSessionId: challenge, publicKey });
    },

    async verifyWebAuthn(input: {
      readonly invitationToken: unknown;
      readonly registrationSessionId: unknown;
      readonly credential: unknown;
    }): Promise<void> {
      const { invitation } = await requireInvitation(input.invitationToken);
      if (!invitation.emailVerifiedAt || !invitation.webauthnChallenge ||
          input.registrationSessionId !== invitation.webauthnChallenge ||
          !invitation.webauthnChallengeExpiresAt ||
          invitation.webauthnChallengeExpiresAt.getTime() <= now().getTime()) {
        throw new ApplicationError('CONFLICT_STATE', 'Passkey enrollment session is invalid or expired.');
      }
      const verified = await dependencies.webauthn.verifyRegistration({
        response: input.credential,
        expectedChallenge: invitation.webauthnChallenge,
        challengeExpiresAt: invitation.webauthnChallengeExpiresAt,
      });
      if (verified.userVerified !== true) throw new ApplicationError('FORBIDDEN', 'Device user verification is required.');
      const saved = await dependencies.repository.markWebAuthnVerified({
        invitationId: invitation.invitationId,
        expectedChallenge: invitation.webauthnChallenge,
        credentialId: verified.credentialId,
        publicKey: verified.publicKey,
        signCount: verified.signCount,
        transports: verified.transports,
        at: now(),
      });
      if (!saved) throw new ApplicationError('CONFLICT_STATE', 'Passkey verification could not be recorded.');
    },

    async complete(input: { readonly invitationToken: unknown; readonly pin: unknown }): Promise<{ readonly activated: true; readonly managerId: string }> {
      const { invitation } = await requireInvitation(input.invitationToken);
      if (!invitation.emailVerifiedAt || !invitation.webauthnVerifiedAt) {
        throw new ApplicationError('CONFLICT_STATE', 'Email verification and passkey enrollment are required before activation.');
      }
      const pinHash = await dependencies.pinHasher.hash(validatePin(input.pin));
      const activated = await dependencies.repository.completeRegistration({
        invitationId: invitation.invitationId,
        pinHash,
        at: now(),
      });
      if (!activated) throw new ApplicationError('CONFLICT_STATE', 'Manager registration could not be completed.');
      return Object.freeze({ activated: true, managerId: activated.managerId });
    },
  });
}
