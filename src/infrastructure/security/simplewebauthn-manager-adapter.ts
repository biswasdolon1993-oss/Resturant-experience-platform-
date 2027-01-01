import { createHash } from 'node:crypto';
import {
  generateRegistrationOptions,
  verifyRegistrationResponse,
  type RegistrationResponseJSON,
} from '@simplewebauthn/server';
import type { ManagerWebAuthn } from '../../application/manager-registration-service.ts';
import { ApplicationError } from '../../shared-kernel/errors.ts';

export interface SimpleWebAuthnManagerConfig {
  readonly rpName: string;
  readonly rpId: string;
  readonly expectedOrigin: string;
}

/** Maintained SimpleWebAuthn protocol implementation for Manager passkey enrollment. */
export class SimpleWebAuthnManagerAdapter implements ManagerWebAuthn {
  private readonly config: SimpleWebAuthnManagerConfig;

  constructor(config: SimpleWebAuthnManagerConfig) {
    const rpName = config.rpName.trim();
    const rpId = config.rpId.trim().toLowerCase();
    let origin: URL;
    try {
      origin = new URL(config.expectedOrigin);
    } catch {
      throw new ApplicationError('VALIDATION_FAILED', 'WebAuthn expected origin is invalid.');
    }
    if (!rpName || rpName.length > 64 ||
        !rpId || /[/:\s]/.test(rpId) ||
        origin.origin !== config.expectedOrigin ||
        (origin.protocol !== 'https:' && !(origin.protocol === 'http:' && origin.hostname === 'localhost')) ||
        (origin.hostname !== rpId && !origin.hostname.endsWith('.' + rpId))) {
      throw new ApplicationError('VALIDATION_FAILED', 'WebAuthn relying-party configuration is invalid.');
    }
    this.config = Object.freeze({ rpName, rpId, expectedOrigin: config.expectedOrigin });
  }

  async issueRegistrationOptions(input: {
    readonly managerId: string;
    readonly fullName: string;
    readonly email: string;
    readonly challenge: string;
  }): Promise<unknown> {
    if (!/^[A-Za-z0-9_-]{32,128}$/.test(input.challenge)) {
      throw new ApplicationError('VALIDATION_FAILED', 'WebAuthn challenge is invalid.');
    }
    try {
      const userId = createHash('sha256').update('vyora:manager-webauthn-user:v1:')
        .update(input.managerId).digest().subarray(0, 16);
      return await generateRegistrationOptions({
        rpName: this.config.rpName,
        rpID: this.config.rpId,
        userID: new Uint8Array(userId),
        userName: input.managerId,
        userDisplayName: input.fullName,
        challenge: input.challenge,
        attestationType: 'none',
        authenticatorSelection: {
          residentKey: 'preferred',
          userVerification: 'required',
        },
      });
    } catch {
      throw new ApplicationError('INTERNAL', 'Passkey registration options could not be generated.');
    }
  }

  async verifyRegistration(input: {
    readonly response: unknown;
    readonly expectedChallenge: string;
    readonly challengeExpiresAt: Date;
  }): Promise<{
    readonly credentialId: string;
    readonly publicKey: Uint8Array;
    readonly signCount: number;
    readonly transports: readonly string[];
    readonly userVerified: true;
  }> {
    if (!input.response || typeof input.response !== 'object' ||
        !/^[A-Za-z0-9_-]{32,128}$/.test(input.expectedChallenge) ||
        !(input.challengeExpiresAt instanceof Date) ||
        !Number.isFinite(input.challengeExpiresAt.getTime()) ||
        input.challengeExpiresAt.getTime() <= Date.now()) {
      throw new ApplicationError('CONFLICT_STATE', 'Passkey enrollment challenge is invalid or expired.');
    }
    try {
      const result = await verifyRegistrationResponse({
        response: input.response as RegistrationResponseJSON,
        expectedChallenge: input.expectedChallenge,
        expectedOrigin: this.config.expectedOrigin,
        expectedRPID: this.config.rpId,
        requireUserVerification: true,
      });
      if (!result.verified || !result.registrationInfo) {
        throw new ApplicationError('FORBIDDEN', 'Passkey registration could not be verified.');
      }
      const credential = result.registrationInfo.credential;
      if (!credential.id || !(credential.publicKey instanceof Uint8Array) ||
          credential.publicKey.length < 32 || credential.publicKey.length > 4096 ||
          !Number.isSafeInteger(credential.counter) || credential.counter < 0) {
        throw new ApplicationError('FORBIDDEN', 'Passkey registration returned invalid credential data.');
      }
      return Object.freeze({
        credentialId: credential.id,
        publicKey: new Uint8Array(credential.publicKey),
        signCount: credential.counter,
        transports: Object.freeze([...(credential.transports ?? [])]),
        userVerified: true,
      });
    } catch (error) {
      if (error instanceof ApplicationError) throw error;
      throw new ApplicationError('FORBIDDEN', 'Passkey registration verification failed.');
    }
  }
}
