import {
  generateAuthenticationOptions,
  verifyAuthenticationResponse,
  type AuthenticationResponseJSON,
  type AuthenticatorTransportFuture,
} from '@simplewebauthn/server';
import { ApplicationError } from '../../shared-kernel/errors.ts';

export interface ManagerWebAuthnLoginCredential {
  readonly credentialId: string;
  readonly publicKey: Uint8Array;
  readonly signCount: number;
  readonly transports: readonly string[];
}

export interface ManagerWebAuthnLoginConfig {
  readonly rpId: string;
  readonly expectedOrigin: string;
}

export interface VerifiedManagerWebAuthnLogin {
  readonly credentialId: string;
  readonly newSignCount: number;
  readonly userVerified: true;
  readonly deviceType: 'singleDevice' | 'multiDevice';
  readonly backedUp: boolean;
}

function decodeChallenge(challenge: string): Uint8Array | undefined {
  if (!/^[A-Za-z0-9_-]{43}$/.test(challenge)) return undefined;
  const decoded = Buffer.from(challenge, 'base64url');
  if (decoded.length !== 32 || decoded.toString('base64url') !== challenge) return undefined;
  return new Uint8Array(decoded);
}

/**
 * WebAuthn passkey authentication for Manager accounts.
 *
 * This adapter proves possession of one registered passkey with user
 * verification. It deliberately does not claim to identify fingerprint
 * versus face; those remain separate native factors in Manager Login.
 */
export class SimpleWebAuthnManagerLoginAdapter {
  private readonly config: ManagerWebAuthnLoginConfig;

  constructor(config: ManagerWebAuthnLoginConfig) {
    const rpId = config.rpId.trim().toLowerCase();
    let origin: URL;
    try {
      origin = new URL(config.expectedOrigin);
    } catch {
      throw new ApplicationError('VALIDATION_FAILED', 'WebAuthn expected origin is invalid.');
    }
    if (!rpId || rpId.includes('/') || rpId.includes(':') || /\s/.test(rpId) || origin.origin !== config.expectedOrigin ||
        (origin.protocol !== 'https:' && !(origin.protocol === 'http:' && origin.hostname === 'localhost')) ||
        (origin.hostname !== rpId && !origin.hostname.endsWith('.' + rpId))) {
      throw new ApplicationError('VALIDATION_FAILED', 'WebAuthn relying-party configuration is invalid.');
    }
    this.config = Object.freeze({ rpId, expectedOrigin: config.expectedOrigin });
  }

  async issueAuthenticationOptions(input: {
    readonly challenge: string;
    readonly credentials: readonly ManagerWebAuthnLoginCredential[];
  }): Promise<unknown> {
    const challengeBytes = decodeChallenge(input.challenge);
    if (!challengeBytes ||
        !Array.isArray(input.credentials) || input.credentials.length < 1 ||
        input.credentials.length > 20) {
      throw new ApplicationError('VALIDATION_FAILED', 'WebAuthn authentication options are invalid.');
    }
    const allowCredentials = input.credentials.map((credential) => {
      if (!credential.credentialId || credential.credentialId.length > 1024 ||
          !(credential.publicKey instanceof Uint8Array) ||
          !Number.isSafeInteger(credential.signCount) || credential.signCount < 0) {
        throw new ApplicationError('INTERNAL', 'Stored passkey credential is invalid.');
      }
      return {
        id: credential.credentialId,
        transports: credential.transports as AuthenticatorTransportFuture[],
      };
    });
    try {
      return await generateAuthenticationOptions({
        rpID: this.config.rpId,
        challenge: challengeBytes,
        allowCredentials,
        userVerification: 'required',
        timeout: 120_000,
      });
    } catch {
      throw new ApplicationError('INTERNAL', 'Passkey authentication options could not be generated.');
    }
  }

  async verifyAuthentication(input: {
    readonly response: unknown;
    readonly expectedChallenge: string;
    readonly challengeExpiresAt: Date;
    readonly credential: ManagerWebAuthnLoginCredential;
  }): Promise<VerifiedManagerWebAuthnLogin> {
    if (!input.response || typeof input.response !== 'object' ||
        !decodeChallenge(input.expectedChallenge) ||
        !(input.challengeExpiresAt instanceof Date) ||
        !Number.isFinite(input.challengeExpiresAt.getTime()) ||
        input.challengeExpiresAt.getTime() <= Date.now()) {
      throw new ApplicationError('CONFLICT_STATE', 'Passkey authentication challenge is invalid or expired.');
    }
    const credential = input.credential;
    if (!credential.credentialId || credential.credentialId.length > 1024 ||
        !(credential.publicKey instanceof Uint8Array) ||
        credential.publicKey.length < 32 || credential.publicKey.length > 4096 ||
        !Number.isSafeInteger(credential.signCount) || credential.signCount < 0) {
      throw new ApplicationError('FORBIDDEN', 'Passkey credential is invalid.');
    }
    try {
      const result = await verifyAuthenticationResponse({
        response: input.response as AuthenticationResponseJSON,
        expectedChallenge: input.expectedChallenge,
        expectedOrigin: this.config.expectedOrigin,
        expectedRPID: this.config.rpId,
        credential: {
          id: credential.credentialId,
          publicKey: credential.publicKey,
          counter: credential.signCount,
          transports: credential.transports as AuthenticatorTransportFuture[],
        },
        requireUserVerification: true,
      });
      if (!result.verified || result.authenticationInfo.userVerified !== true) {
        throw new ApplicationError('FORBIDDEN', 'Passkey authentication could not be verified.');
      }
      const newSignCount = result.authenticationInfo.newCounter;
      if (!Number.isSafeInteger(newSignCount) || newSignCount < 0 ||
          (credential.signCount > 0 && newSignCount > 0 && newSignCount <= credential.signCount)) {
        throw new ApplicationError('FORBIDDEN', 'Passkey authenticator counter is invalid.');
      }
      return Object.freeze({
        credentialId: credential.credentialId,
        newSignCount,
        userVerified: true,
        deviceType: result.authenticationInfo.credentialDeviceType,
        backedUp: result.authenticationInfo.credentialBackedUp,
      });
    } catch (error) {
      if (error instanceof ApplicationError) throw error;
      throw new ApplicationError('FORBIDDEN', 'Passkey authentication verification failed.');
    }
  }
}
