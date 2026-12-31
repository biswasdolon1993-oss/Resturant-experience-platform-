import { randomInt } from 'node:crypto';
import { ApplicationError } from '../shared-kernel/errors.ts';

export type StaffInvitationRole = 'manager' | 'waiter' | 'kitchen';
export type RegistryInvitationKind = 'STAFF' | 'OWNER_ACTIVATION';

export interface RegistryInvitationRecord {
  readonly registryId: string;
  readonly tenantId: string;
  readonly outletId: string;
  readonly kind: RegistryInvitationKind;
  readonly identifierFingerprint: string;
  readonly fingerprintKeyVersion: number;
  readonly activationSecretHash: string;
  readonly permittedRole: 'owner' | StaffInvitationRole;
  readonly status: 'ISSUED' | 'DISTRIBUTED' | 'REDEEMED' | 'REVOKED' | 'EXPIRED';
  readonly expiresAt: Date;
}

export interface StaffIdRegistryRepository {
  createInvitation(input: {
    readonly tenantId: string;
    readonly outletId: string;
    readonly kind: RegistryInvitationKind;
    readonly identifierFingerprint: string;
    readonly fingerprintKeyVersion: number;
    readonly activationSecretHash: string;
    readonly permittedRole: 'owner' | StaffInvitationRole;
    readonly expiresAt: Date;
  }): Promise<boolean>;
  findInvitation(input: {
    readonly tenantId: string;
    readonly identifierFingerprint: string;
    readonly fingerprintKeyVersion: number;
  }): Promise<RegistryInvitationRecord | null>;
  redeemOwnerActivation(input: {
    readonly registryId: string;
    readonly tenantId: string;
    readonly outletId: string;
    readonly accountId: string;
    readonly at: Date;
  }): Promise<boolean>;
}

export interface StaffIdRegistryCrypto {
  fingerprint(input: { readonly tenantId: string; readonly identifier: string }): string;
  createStaffIdentifier(input: { readonly firstName: string; readonly suffix: number }): string;
  createOwnerActivationIdentifier(): string;
  createActivationSecret(): string;
  hashActivationSecret(secret: string): Promise<string>;
  verifyActivationSecret(secret: string, encodedHash: string): Promise<boolean>;
}

export interface StaffIdRegistryDependencies {
  readonly repository: StaffIdRegistryRepository;
  readonly crypto: StaffIdRegistryCrypto;
  readonly fingerprintKeyVersion: number;
  readonly now?: () => Date;
}

function requireUuid(value: unknown, field: string): string {
  if (typeof value !== 'string' ||
      !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(value)) {
    throw new ApplicationError('VALIDATION_FAILED', field + ' is invalid.');
  }
  return value;
}

function validateExpiry(expiresAt: Date, now: Date): void {
  if (!(expiresAt instanceof Date) || !Number.isFinite(expiresAt.getTime()) ||
      expiresAt.getTime() <= now.getTime() || expiresAt.getTime() > now.getTime() + 366 * 24 * 60 * 60 * 1000) {
    throw new ApplicationError('VALIDATION_FAILED', 'Invitation expiry must be within the next 366 days.');
  }
}

function normalizeFirstName(value: unknown): string {
  if (typeof value !== 'string' || value.length > 100) {
    throw new ApplicationError('VALIDATION_FAILED', 'Staff first name is invalid.');
  }
  const normalized = value.normalize('NFKD').replace(/\p{M}/gu, '').toUpperCase().replace(/[^A-Z]/g, '');
  if (normalized.length < 2 || normalized.length > 16) {
    throw new ApplicationError('VALIDATION_FAILED', 'Staff first name must contain 2 to 16 letters after normalization.');
  }
  return normalized;
}

function validateActivationSecret(value: unknown): string {
  if (typeof value !== 'string' || !/^[A-Za-z0-9_-]{32}$/.test(value)) {
    throw new ApplicationError('VALIDATION_FAILED', 'Activation secret is invalid.');
  }
  return value;
}

export function createStaffIdRegistryService(dependencies: StaffIdRegistryDependencies) {
  const now = dependencies.now ?? (() => new Date());
  if (!Number.isSafeInteger(dependencies.fingerprintKeyVersion) ||
      dependencies.fingerprintKeyVersion < 1 || dependencies.fingerprintKeyVersion > 32767) {
    throw new TypeError('A valid Staff ID fingerprint key version is required.');
  }

  return Object.freeze({
    async issueStaffInvitation(input: {
      readonly tenantId: string;
      readonly outletId: string;
      readonly firstName: string;
      readonly permittedRole: StaffInvitationRole;
      readonly expiresAt: Date;
    }): Promise<{ readonly staffId: string; readonly activationSecret: string }> {
      const tenantId = requireUuid(input.tenantId, 'Tenant ID');
      const outletId = requireUuid(input.outletId, 'Outlet ID');
      if (!['manager', 'waiter', 'kitchen'].includes(input.permittedRole)) {
        throw new ApplicationError('VALIDATION_FAILED', 'Staff invitation role is invalid.');
      }
      const firstName = normalizeFirstName(input.firstName);
      const issuedAt = now();
      validateExpiry(input.expiresAt, issuedAt);

      for (let attempt = 0; attempt < 100; attempt += 1) {
        const suffix = randomInt(0, 100);
        const staffId = dependencies.crypto.createStaffIdentifier({ firstName, suffix });
        const identifierFingerprint = dependencies.crypto.fingerprint({ tenantId, identifier: staffId });
        const activationSecret = dependencies.crypto.createActivationSecret();
        const activationSecretHash = await dependencies.crypto.hashActivationSecret(activationSecret);
        const created = await dependencies.repository.createInvitation({
          tenantId, outletId, kind: 'STAFF', identifierFingerprint,
          fingerprintKeyVersion: dependencies.fingerprintKeyVersion,
          activationSecretHash, permittedRole: input.permittedRole, expiresAt: input.expiresAt,
        });
        if (created) return Object.freeze({ staffId, activationSecret });
      }
      throw new ApplicationError('CONFLICT_STATE', 'The Staff ID namespace is exhausted for this name. Try a different name.');
    },

    async issueOwnerActivation(input: {
      readonly tenantId: string;
      readonly outletId: string;
      readonly expiresAt: Date;
    }): Promise<{ readonly ownerActivationId: string; readonly activationSecret: string }> {
      const tenantId = requireUuid(input.tenantId, 'Tenant ID');
      const outletId = requireUuid(input.outletId, 'Outlet ID');
      const issuedAt = now();
      validateExpiry(input.expiresAt, issuedAt);
      const ownerActivationId = dependencies.crypto.createOwnerActivationIdentifier();
      const activationSecret = dependencies.crypto.createActivationSecret();
      const identifierFingerprint = dependencies.crypto.fingerprint({ tenantId, identifier: ownerActivationId });
      const activationSecretHash = await dependencies.crypto.hashActivationSecret(activationSecret);
      const created = await dependencies.repository.createInvitation({
        tenantId, outletId, kind: 'OWNER_ACTIVATION', identifierFingerprint,
        fingerprintKeyVersion: dependencies.fingerprintKeyVersion,
        activationSecretHash, permittedRole: 'owner', expiresAt: input.expiresAt,
      });
      if (!created) throw new ApplicationError('CONFLICT_STATE', 'Owner activation issuance conflicted. Retry issuance.');
      return Object.freeze({ ownerActivationId, activationSecret });
    },

    async redeemOwnerActivation(input: {
      readonly tenantId: string;
      readonly outletId: string;
      readonly ownerActivationId: string;
      readonly activationSecret: string;
      readonly accountId: string;
    }): Promise<boolean> {
      const tenantId = requireUuid(input.tenantId, 'Tenant ID');
      const outletId = requireUuid(input.outletId, 'Outlet ID');
      const accountId = requireUuid(input.accountId, 'Account ID');
      if (typeof input.ownerActivationId !== 'string' ||
          !/^VYO-OWN-[A-F0-9]{24}$/.test(input.ownerActivationId)) {
        throw new ApplicationError('VALIDATION_FAILED', 'Owner Activation ID is invalid.');
      }
      const activationSecret = validateActivationSecret(input.activationSecret);
      const identifierFingerprint = dependencies.crypto.fingerprint({
        tenantId, identifier: input.ownerActivationId,
      });
      const record = await dependencies.repository.findInvitation({
        tenantId, identifierFingerprint, fingerprintKeyVersion: dependencies.fingerprintKeyVersion,
      });
      if (!record || record.kind !== 'OWNER_ACTIVATION' || record.outletId !== outletId ||
          record.status !== 'ISSUED' || record.expiresAt.getTime() <= now().getTime()) return false;
      if (!await dependencies.crypto.verifyActivationSecret(activationSecret, record.activationSecretHash)) return false;
      return dependencies.repository.redeemOwnerActivation({
        registryId: record.registryId, tenantId, outletId, accountId, at: now(),
      });
    },
  });
}
