import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import test from 'node:test';
import { createStaffIdRegistryService } from './staff-id-registry.ts';
import type {
  RegistryInvitationRecord,
  StaffIdRegistryCrypto,
  StaffIdRegistryRepository,
} from './staff-id-registry.ts';

const tenantId = '11111111-1111-4111-8111-111111111111';
const outletId = '22222222-2222-4222-8222-222222222222';
const accountId = '33333333-3333-4333-8333-333333333333';
const now = new Date('2026-12-31T00:00:00.000Z');

function setup() {
  const records = new Map<string, RegistryInvitationRecord>();
  const redemptions: unknown[] = [];
  const repository: StaffIdRegistryRepository = {
    async createInvitation(input) {
      const key = input.tenantId + ':' + input.identifierFingerprint;
      if (records.has(key)) return false;
      records.set(key, Object.freeze({
        registryId: '44444444-4444-4444-8444-444444444444',
        tenantId: input.tenantId,
        outletId: input.outletId,
        kind: input.kind,
        identifierFingerprint: input.identifierFingerprint,
        fingerprintKeyVersion: input.fingerprintKeyVersion,
        activationSecretHash: input.activationSecretHash,
        permittedRole: input.permittedRole,
        status: 'ISSUED',
        expiresAt: input.expiresAt,
      }));
      return true;
    },
    async findInvitation(input) {
      return records.get(input.tenantId + ':' + input.identifierFingerprint) ?? null;
    },
    async redeemOwnerActivation(input) {
      redemptions.push(input);
      return true;
    },
  };
  const crypto: StaffIdRegistryCrypto = {
    fingerprint: ({ tenantId: tenant, identifier }) => createHash('sha256').update(tenant + ':' + identifier.toUpperCase()).digest('hex'),
    createStaffIdentifier: ({ firstName, suffix }) => firstName + '-' + String(suffix).padStart(2, '0'),
    createOwnerActivationIdentifier: () => 'VYO-OWN-0123456789ABCDEF01234567',
    createActivationSecret: () => 'A'.repeat(32),
    hashActivationSecret: async secret => 'argon2id-hash-of-' + secret,
    verifyActivationSecret: async (secret, hash) => hash === 'argon2id-hash-of-' + secret,
  };
  return {
    service: createStaffIdRegistryService({ repository, crypto, fingerprintKeyVersion: 1, now: () => new Date(now) }),
    records,
    redemptions,
  };
}

test('issues a memorable Staff ID and returns its independent activation secret once', async () => {
  const { service, records } = setup();
  const issued = await service.issueStaffInvitation({
    tenantId, outletId, firstName: 'Rohan', permittedRole: 'waiter',
    expiresAt: new Date('2027-01-30T00:00:00.000Z'),
  });
  assert.match(issued.staffId, /^ROHAN-\d{2}$/);
  assert.equal(issued.activationSecret, 'A'.repeat(32));
  assert.equal(records.size, 1);
  const stored = [...records.values()][0]!;
  assert.equal(stored.kind, 'STAFF');
  assert.equal(stored.permittedRole, 'waiter');
  assert.equal(stored.activationSecretHash, 'argon2id-hash-of-' + issued.activationSecret);
  assert.equal(stored.identifierFingerprint.includes('ROHAN'), false);
});

test('rejects malformed tenant, outlet, role, name and expiry inputs', async () => {
  const { service } = setup();
  await assert.rejects(() => service.issueStaffInvitation({
    tenantId: 'not-a-uuid', outletId, firstName: 'Rohan', permittedRole: 'waiter',
    expiresAt: new Date('2027-01-30T00:00:00.000Z'),
  }));
  await assert.rejects(() => service.issueStaffInvitation({
    tenantId, outletId, firstName: 'Rohan', permittedRole: 'owner' as unknown as 'waiter',
    expiresAt: new Date('2027-01-30T00:00:00.000Z'),
  }));
  await assert.rejects(() => service.issueStaffInvitation({
    tenantId, outletId, firstName: 'R', permittedRole: 'waiter',
    expiresAt: new Date('2027-01-30T00:00:00.000Z'),
  }));
  await assert.rejects(() => service.issueStaffInvitation({
    tenantId, outletId, firstName: 'Rohan', permittedRole: 'waiter',
    expiresAt: new Date('2026-12-30T00:00:00.000Z'),
  }));
});

test('issues a distinct Vyora Owner Activation ID with an owner-only role', async () => {
  const { service, records } = setup();
  const issued = await service.issueOwnerActivation({
    tenantId, outletId, expiresAt: new Date('2027-01-30T00:00:00.000Z'),
  });
  assert.match(issued.ownerActivationId, /^VYO-OWN-[A-F0-9]{24}$/);
  assert.equal(issued.activationSecret, 'A'.repeat(32));
  const stored = [...records.values()][0]!;
  assert.equal(stored.kind, 'OWNER_ACTIVATION');
  assert.equal(stored.permittedRole, 'owner');
});

test('redeems an Owner Activation ID once its identifier and independent secret verify', async () => {
  const { service, redemptions } = setup();
  const issued = await service.issueOwnerActivation({
    tenantId, outletId, expiresAt: new Date('2027-01-30T00:00:00.000Z'),
  });
  const redeemed = await service.redeemOwnerActivation({
    tenantId, outletId, ownerActivationId: issued.ownerActivationId,
    activationSecret: issued.activationSecret, accountId,
  });
  assert.equal(redeemed, true);
  assert.equal(redemptions.length, 1);
  assert.deepEqual(redemptions[0], {
    registryId: '44444444-4444-4444-8444-444444444444',
    tenantId, outletId, accountId, at: now,
  });
});

test('rejects incorrect activation secret and does not consume the Owner Activation ID', async () => {
  const { service, redemptions } = setup();
  const issued = await service.issueOwnerActivation({
    tenantId, outletId, expiresAt: new Date('2027-01-30T00:00:00.000Z'),
  });
  const redeemed = await service.redeemOwnerActivation({
    tenantId, outletId, ownerActivationId: issued.ownerActivationId,
    activationSecret: 'B'.repeat(32), accountId,
  });
  assert.equal(redeemed, false);
  assert.equal(redemptions.length, 0);
});

test('rejects owner activation redemption against a different outlet', async () => {
  const { service, redemptions } = setup();
  const issued = await service.issueOwnerActivation({
    tenantId, outletId, expiresAt: new Date('2027-01-30T00:00:00.000Z'),
  });
  const redeemed = await service.redeemOwnerActivation({
    tenantId, outletId: '55555555-5555-4555-8555-555555555555',
    ownerActivationId: issued.ownerActivationId,
    activationSecret: issued.activationSecret, accountId,
  });
  assert.equal(redeemed, false);
  assert.equal(redemptions.length, 0);
});
