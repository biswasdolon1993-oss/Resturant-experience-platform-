import { createHash, randomBytes } from 'node:crypto';
import { ApplicationError } from '../shared-kernel/errors.ts';

const MANAGER_ID = /^VYR-MGR-[A-Z0-9]{4,8}$/;
const CHALLENGE_TTL_MS = 2 * 60 * 1000;
const GENERIC_DENIAL = 'Manager authentication could not be completed.';

export interface ManagerLoginIdentity {
  readonly accountId: string;
  readonly tenantId: string;
  readonly outletId: string;
  readonly managerId: string;
  readonly fullName: string;
  readonly pinHash: string;
  readonly credentialVersion: number;
  readonly accountStatus: 'ACTIVE' | 'SUSPENDED' | 'DISABLED';
  readonly membershipStatus: 'ACTIVE' | 'SUSPENDED' | 'REMOVED';
  readonly role: string;
}

export interface ManagerLoginChallenge {
  readonly challengeId: string;
  readonly managerId: string;
  readonly deviceId: string;
  readonly nonce: string;
  readonly expiresAt: Date;
}

export interface ManagerLoginRepository {
  findByManagerId(managerId: string): Promise<ManagerLoginIdentity | null>;
  createChallenge(input: {
    managerId: string;
    deviceId: string;
    nonceHash: string;
    expiresAt: Date;
    at: Date;
  }): Promise<ManagerLoginChallenge>;
  consumeChallenge(input: {
    challengeId: string;
    managerId: string;
    deviceId: string;
    nonceHash: string;
    at: Date;
  }): Promise<boolean>;
}

export interface ManagerLoginPinVerifier {
  verify(pin: string, encodedHash: string): Promise<boolean>;
}

export interface ManagerBiometricAssertionVerifier {
  /** Must validate a trusted native assertion bound to the challenge and modality. */
  verify(input: {
    modality: 'FINGERPRINT' | 'FACE';
    assertion: unknown;
    challenge: string;
    managerId: string;
    deviceId: string;
    accountId: string;
  }): Promise<boolean>;
}

export interface ManagerLoginSessionIssuer {
  create(input: {
    accountId: string;
    tenantId: string;
    outletId: string;
    credentialVersion: number;
    authenticationMethods: readonly ['VYORA_PIN', 'FINGERPRINT', 'FACE'];
    deviceId: string;
  }): Promise<{
    readonly sessionId: string;
    readonly token: string;
    readonly idleExpiresAt: number;
    readonly absoluteExpiresAt: number;
  }>;
}

export interface ManagerLoginDependencies {
  readonly repository: ManagerLoginRepository;
  readonly pinVerifier: ManagerLoginPinVerifier;
  readonly biometricVerifier: ManagerBiometricAssertionVerifier;
  readonly sessions: ManagerLoginSessionIssuer;
  readonly now?: () => Date;
}

function requireText(value: unknown, field: string, max: number): string {
  if (typeof value !== 'string' || value.trim().length === 0 || value.length > max) {
    throw new ApplicationError('VALIDATION_FAILED', `${field} is invalid.`);
  }
  return value.trim();
}

function digest(value: string): string {
  return createHash('sha256').update(value, 'utf8').digest('hex');
}

/**
 * Manager authentication deliberately requires two independently verified
 * biometric assertions. WebAuthn userVerification=true is not accepted as
 * proof of either modality. A production verifier must validate native,
 * modality-specific, device-bound evidence; unsupported platforms fail closed.
 */
export function createManagerLoginService(dependencies: ManagerLoginDependencies) {
  const now = dependencies.now ?? (() => new Date());

  async function issueChallenge(input: { managerId: unknown; deviceId: unknown }) {
    const managerId = requireText(input.managerId, 'Manager ID', 20).toUpperCase();
    const deviceId = requireText(input.deviceId, 'Device ID', 128);
    if (!MANAGER_ID.test(managerId)) {
      throw new ApplicationError('VALIDATION_FAILED', 'Manager ID is invalid.');
    }
    const at = now();
    if (!(at instanceof Date) || !Number.isFinite(at.getTime())) {
      throw new ApplicationError('INTERNAL', 'Authentication clock is unavailable.');
    }
    const nonce = randomBytes(32).toString('base64url');
    const challenge = await dependencies.repository.createChallenge({
      managerId,
      deviceId,
      nonceHash: digest(nonce),
      expiresAt: new Date(at.getTime() + CHALLENGE_TTL_MS),
      at,
    });
    if (!challenge || typeof challenge.challengeId !== 'string' ||
        challenge.managerId !== managerId || challenge.deviceId !== deviceId ||
        challenge.nonce !== nonce || challenge.expiresAt.getTime() <= at.getTime()) {
      throw new ApplicationError('INTERNAL', 'Authentication challenge could not be created.');
    }
    return Object.freeze({
      challengeId: challenge.challengeId,
      challenge: nonce,
      expiresAt: challenge.expiresAt.toISOString(),
      requiredFactors: Object.freeze(['VYORA_PIN', 'FINGERPRINT', 'FACE'] as const),
    });
  }

  async function authenticate(input: {
    managerId: unknown;
    deviceId: unknown;
    challengeId: unknown;
    challenge: unknown;
    pin: unknown;
    fingerprintAssertion: unknown;
    faceAssertion: unknown;
  }) {
    const managerId = requireText(input.managerId, 'Manager ID', 20).toUpperCase();
    const deviceId = requireText(input.deviceId, 'Device ID', 128);
    const challengeId = requireText(input.challengeId, 'Challenge ID', 128);
    const challenge = requireText(input.challenge, 'Challenge', 128);
    if (!MANAGER_ID.test(managerId) || !/^[A-Za-z0-9_-]{43}$/.test(challenge)) {
      throw new ApplicationError('VALIDATION_FAILED', 'Manager authentication input is invalid.');
    }
    if (typeof input.pin !== 'string' || !/^\\d{4,6}$/.test(input.pin)) {
      throw new ApplicationError('UNAUTHENTICATED', GENERIC_DENIAL);
    }
    if (input.fingerprintAssertion === undefined || input.faceAssertion === undefined ||
        input.fingerprintAssertion === null || input.faceAssertion === null) {
      throw new ApplicationError('UNAUTHENTICATED', GENERIC_DENIAL);
    }

    const identity = await dependencies.repository.findByManagerId(managerId);
    if (!identity || identity.role !== 'manager' ||
        identity.accountStatus !== 'ACTIVE' || identity.membershipStatus !== 'ACTIVE' ||
        !Number.isSafeInteger(identity.credentialVersion) || identity.credentialVersion < 1) {
      throw new ApplicationError('UNAUTHENTICATED', GENERIC_DENIAL);
    }

    const pinValid = await dependencies.pinVerifier.verify(input.pin, identity.pinHash);
    if (!pinValid) throw new ApplicationError('UNAUTHENTICATED', GENERIC_DENIAL);

    const [fingerprintValid, faceValid] = await Promise.all([
      dependencies.biometricVerifier.verify({
        modality: 'FINGERPRINT', assertion: input.fingerprintAssertion,
        challenge, managerId, deviceId, accountId: identity.accountId,
      }),
      dependencies.biometricVerifier.verify({
        modality: 'FACE', assertion: input.faceAssertion,
        challenge, managerId, deviceId, accountId: identity.accountId,
      }),
    ]);
    if (fingerprintValid !== true || faceValid !== true) {
      throw new ApplicationError('UNAUTHENTICATED', GENERIC_DENIAL);
    }

    const consumed = await dependencies.repository.consumeChallenge({
      challengeId,
      managerId,
      deviceId,
      nonceHash: digest(challenge),
      at: now(),
    });
    if (!consumed) throw new ApplicationError('UNAUTHENTICATED', GENERIC_DENIAL);

    const session = await dependencies.sessions.create({
      accountId: identity.accountId,
      tenantId: identity.tenantId,
      outletId: identity.outletId,
      credentialVersion: identity.credentialVersion,
      authenticationMethods: ['VYORA_PIN', 'FINGERPRINT', 'FACE'],
      deviceId,
    });
    return Object.freeze({
      sessionId: session.sessionId,
      token: session.token,
      idleExpiresAt: session.idleExpiresAt,
      absoluteExpiresAt: session.absoluteExpiresAt,
      manager: Object.freeze({
        managerId: identity.managerId,
        fullName: identity.fullName,
        tenantId: identity.tenantId,
        outletId: identity.outletId,
      }),
    });
  }

  return Object.freeze({ issueChallenge, authenticate });
}
