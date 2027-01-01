import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import test from 'node:test';
import {
  createManagerRegistrationService,
  type ManagerRegistrationInvitation,
  type ManagerRegistrationRepository,
} from './manager-registration-service.ts';
import { ApplicationError } from '../shared-kernel/errors.ts';

const TENANT_ID = '11111111-1111-4111-8111-111111111111';
const OUTLET_ID = '22222222-2222-4222-8222-222222222222';
const OWNER_ID = '33333333-3333-4333-8333-333333333333';
const START = new Date('2027-01-01T10:00:00.000Z');

function makeHarness() {
  let currentTime = new Date(START);
  let invitation: ManagerRegistrationInvitation | null = null;
  let storedTokenHash = '';
  let storedActivationHash = '';
  let sentOtp: string | null = null;
  let hashedPin: string | null = null;
  let completed = false;
  let completeCalls = 0;

  const repository: ManagerRegistrationRepository = {
    async issueInvitation(input) {
      storedTokenHash = input.tokenHash;
      storedActivationHash = input.activationSecretHash;
      invitation = {
        invitationId: '44444444-4444-4444-8444-444444444444',
        registryId: input.registryId,
        registryActivationSecretHash: input.activationSecretHash,
        registryStatus: 'ISSUED',
        registryExpiresAt: new Date(input.expiresAt),
        tenantId: input.tenantId,
        outletId: input.outletId,
        managerId: input.managerId,
        authorizedEmail: input.authorizedEmail,
        status: 'ISSUED',
        expiresAt: new Date(input.expiresAt),
        fullName: null,
        otpExpiresAt: null,
        otpLastSentAt: null,
        otpFailedAttempts: 0,
        emailVerifiedAt: null,
        webauthnChallenge: null,
        webauthnChallengeExpiresAt: null,
        webauthnVerifiedAt: null,
      };
    },
    async findByTokenHash(hash) {
      return invitation && hash === storedTokenHash ? invitation : null;
    },
    async setFullNameAndOtp(input) {
      if (!invitation || invitation.emailVerifiedAt || invitation.otpFailedAttempts >= 5) return false;
      invitation = {
        ...invitation,
        fullName: input.fullName,
        otpExpiresAt: new Date(input.otpExpiresAt),
        otpLastSentAt: new Date(input.sentAt),
        otpFailedAttempts: 0,
        status: 'OTP_SENT',
      };
      (invitation as ManagerRegistrationInvitation & { otpHash?: string }).otpHash = input.otpHash;
      return true;
    },
    async verifyOtpAtomically(input) {
      if (!invitation || invitation.status !== 'OTP_SENT' ||
          !invitation.otpExpiresAt || invitation.otpExpiresAt <= input.at ||
          invitation.expiresAt <= input.at || invitation.otpFailedAttempts >= input.maxAttempts) return false;
      const otpHash = (invitation as ManagerRegistrationInvitation & { otpHash?: string }).otpHash;
      if (otpHash !== input.candidateOtpHash) {
        invitation = { ...invitation, otpFailedAttempts: invitation.otpFailedAttempts + 1 };
        return false;
      }
      invitation = { ...invitation, status: 'EMAIL_VERIFIED', emailVerifiedAt: new Date(input.at) };
      return true;
    },
    async saveWebAuthnChallenge(input) {
      if (!invitation || !invitation.emailVerifiedAt || invitation.expiresAt <= input.at) return false;
      invitation = {
        ...invitation,
        webauthnChallenge: input.challenge,
        webauthnChallengeExpiresAt: new Date(input.expiresAt),
      };
      return true;
    },
    async markWebAuthnVerified(input) {
      if (!invitation || invitation.status !== 'EMAIL_VERIFIED' ||
          invitation.webauthnChallenge !== input.expectedChallenge ||
          !invitation.webauthnChallengeExpiresAt ||
          invitation.webauthnChallengeExpiresAt <= input.at) return false;
      invitation = {
        ...invitation,
        status: 'WEBAUTHN_VERIFIED',
        webauthnChallenge: null,
        webauthnChallengeExpiresAt: null,
        webauthnVerifiedAt: new Date(input.at),
      };
      return true;
    },
    async completeRegistration(input) {
      completeCalls += 1;
      if (!invitation || invitation.status !== 'WEBAUTHN_VERIFIED' ||
          !invitation.emailVerifiedAt || !invitation.webauthnVerifiedAt ||
          invitation.expiresAt <= input.at) return null;
      completed = true;
      invitation = { ...invitation, status: 'REDEEMED', registryStatus: 'REDEEMED' };
      return { accountId: '55555555-5555-4555-8555-555555555555', managerId: invitation.managerId };
    },
  };

  const service = createManagerRegistrationService({
    repository,
    mailer: {
      async sendVerificationOtp(input) {
        sentOtp = input.otpCode;
      },
    },
    pinHasher: {
      async hash(pin) {
        hashedPin = 'argon2id-test-hash:' + pin;
        return hashedPin;
      },
    },
    webauthn: {
      async issueRegistrationOptions(input) {
        return { challenge: input.challenge, user: { name: input.managerId } };
      },
      async verifyRegistration(input) {
        assert.ok(input.expectedChallenge);
        return {
          credentialId: 'test-credential-id',
          publicKey: new Uint8Array(32).fill(7),
          signCount: 0,
          transports: ['internal'],
          userVerified: true,
        };
      },
    },
    otpPepper: 'test-only-manager-otp-pepper-0123456789',
    registryCrypto: {
      fingerprint: ({ tenantId, identifier }) => createHash('sha256').update(tenantId + ':' + identifier).digest('hex'),
      createStaffIdentifier: () => 'unused',
      createOwnerActivationIdentifier: () => 'unused',
      createActivationSecret: () => 'unused',
      async hashActivationSecret(secret) { return 'activation-hash:' + secret; },
      async verifyActivationSecret(secret, hash) { return hash === 'activation-hash:' + secret; },
    },
    fingerprintKeyVersion: 1,
    now: () => new Date(currentTime),
  });

  return {
    service,
    setTime(value: Date) { currentTime = new Date(value); },
    getInvitation: () => invitation,
    getSentOtp: () => sentOtp,
    getStoredTokenHash: () => storedTokenHash,
    getStoredActivationHash: () => storedActivationHash,
    getHashedPin: () => hashedPin,
    wasCompleted: () => completed,
    getCompleteCalls: () => completeCalls,
  };
}

async function issue(harness: ReturnType<typeof makeHarness>) {
  return harness.service.issueInvitation({
    owner: { accountId: OWNER_ID, tenantId: TENANT_ID, outletId: OUTLET_ID, role: 'owner' },
    authorizedEmail: '  Manager.Example@Example.COM ',
  });
}

function hasCode(code: ApplicationError['code']) {
  return (error: unknown) => error instanceof ApplicationError && error.code === code;
}

test('only an Owner with manager-management permission can issue an invitation', async () => {
  const harness = makeHarness();
  await assert.rejects(
    () => harness.service.issueInvitation({
      owner: { accountId: OWNER_ID, tenantId: TENANT_ID, outletId: OUTLET_ID, role: 'manager' },
      authorizedEmail: 'manager@example.com',
    }),
    hasCode('FORBIDDEN'),
  );
  assert.equal(harness.getInvitation(), null);
});

test('issued invitation binds normalized email and scope while storing token digests', async () => {
  const harness = makeHarness();
  const issued = await issue(harness);
  assert.match(issued.managerId, /^VYR-MGR-[A-F0-9]{8}$/);
  assert.equal(harness.getInvitation()?.authorizedEmail, 'manager.example@example.com');
  assert.equal(harness.getInvitation()?.tenantId, TENANT_ID);
  assert.equal(harness.getInvitation()?.outletId, OUTLET_ID);
  assert.equal(harness.getStoredTokenHash(), createHash('sha256').update(issued.invitationToken).digest('hex'));
  assert.notEqual(harness.getStoredTokenHash(), issued.invitationToken);
  assert.equal(harness.getStoredActivationHash(), 'activation-hash:' + issued.invitationToken);
  assert.equal(await harness.service.bootstrap(issued.invitationToken).then(value => value.managerId), issued.managerId);
});

test('an invalid or guessed invitation token cannot bootstrap or send an OTP', async () => {
  const harness = makeHarness();
  await assert.rejects(() => harness.service.bootstrap('A'.repeat(32)), hasCode('NOT_FOUND'));
  await assert.rejects(
    () => harness.service.sendOtp({ invitationToken: 'A'.repeat(32), fullName: 'Test Manager' }),
    hasCode('NOT_FOUND'),
  );
});

test('OTP verification enforces six digits, expires, and locks after five failed attempts', async () => {
  const harness = makeHarness();
  const issued = await issue(harness);
  await harness.service.sendOtp({ invitationToken: issued.invitationToken, fullName: 'Test Manager' });
  await assert.rejects(
    () => harness.service.verifyOtp({ invitationToken: issued.invitationToken, otp: '123' }),
    hasCode('VALIDATION_FAILED'),
  );
  for (let attempt = 0; attempt < 5; attempt += 1) {
    await assert.rejects(
      () => harness.service.verifyOtp({ invitationToken: issued.invitationToken, otp: '999999' }),
      hasCode('FORBIDDEN'),
    );
  }
  await assert.rejects(
    () => harness.service.sendOtp({ invitationToken: issued.invitationToken, fullName: 'Test Manager' }),
    hasCode('RATE_LIMITED'),
  );
  assert.equal(harness.getInvitation()?.otpFailedAttempts, 5);
});

test('expired OTP cannot verify', async () => {
  const harness = makeHarness();
  const issued = await issue(harness);
  await harness.service.sendOtp({ invitationToken: issued.invitationToken, fullName: 'Test Manager' });
  const expiry = harness.getInvitation()?.otpExpiresAt;
  assert.ok(expiry);
  harness.setTime(new Date(expiry.getTime() + 1));
  await assert.rejects(
    () => harness.service.verifyOtp({ invitationToken: issued.invitationToken, otp: harness.getSentOtp() ?? '' }),
    hasCode('CONFLICT_STATE'),
  );
});

test('registration cannot enroll a passkey before email verification or activate before WebAuthn', async () => {
  const harness = makeHarness();
  const issued = await issue(harness);
  await assert.rejects(
    () => harness.service.webauthnOptions({ invitationToken: issued.invitationToken }),
    hasCode('CONFLICT_STATE'),
  );
  await assert.rejects(
    () => harness.service.complete({ invitationToken: issued.invitationToken, pin: '1234' }),
    hasCode('CONFLICT_STATE'),
  );
  assert.equal(harness.getCompleteCalls(), 0);
});

test('complete Manager registration requires OTP, verified WebAuthn and a hashed PIN', async () => {
  const harness = makeHarness();
  const issued = await issue(harness);
  await harness.service.sendOtp({ invitationToken: issued.invitationToken, fullName: 'Test Manager' });
  const otp = harness.getSentOtp();
  assert.ok(otp);
  await harness.service.verifyOtp({ invitationToken: issued.invitationToken, otp });
  const options = await harness.service.webauthnOptions({ invitationToken: issued.invitationToken });
  assert.equal((options.publicKey as { challenge: string }).challenge, options.registrationSessionId);
  await harness.service.verifyWebAuthn({
    invitationToken: issued.invitationToken,
    registrationSessionId: options.registrationSessionId,
    credential: { id: 'test-credential-id', response: {} },
  });
  const result = await harness.service.complete({ invitationToken: issued.invitationToken, pin: '4826' });
  assert.deepEqual(result, { activated: true, managerId: issued.managerId });
  assert.equal(harness.getHashedPin(), 'argon2id-test-hash:4826');
  assert.equal(harness.wasCompleted(), true);
  assert.equal(harness.getInvitation()?.status, 'REDEEMED');
});

test('a WebAuthn challenge cannot be replayed after it has been consumed', async () => {
  const harness = makeHarness();
  const issued = await issue(harness);
  await harness.service.sendOtp({ invitationToken: issued.invitationToken, fullName: 'Test Manager' });
  await harness.service.verifyOtp({ invitationToken: issued.invitationToken, otp: harness.getSentOtp() ?? '' });
  const options = await harness.service.webauthnOptions({ invitationToken: issued.invitationToken });
  await harness.service.verifyWebAuthn({
    invitationToken: issued.invitationToken,
    registrationSessionId: options.registrationSessionId,
    credential: { id: 'test-credential-id', response: {} },
  });
  await assert.rejects(
    () => harness.service.verifyWebAuthn({
      invitationToken: issued.invitationToken,
      registrationSessionId: options.registrationSessionId,
      credential: { id: 'test-credential-id', response: {} },
    }),
    hasCode('CONFLICT_STATE'),
  );
});
