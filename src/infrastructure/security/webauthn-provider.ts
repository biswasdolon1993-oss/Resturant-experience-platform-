import { randomBytes } from 'node:crypto';
import { ApplicationError } from '../../shared-kernel/errors.js';

/**
 * The protocol implementation must be backed by a maintained WebAuthn
 * implementation (for example @simplewebauthn/server). This boundary keeps
 * CBOR, attestation formats, COSE keys and signature algorithms out of
 * application-owned cryptographic code.
 *
 * The composition layer must persist and atomically consume challenges. This
 * provider deliberately does not pretend that an in-memory challenge is
 * replay-safe across processes or restarts.
 */
export interface WebAuthnConfig {
  readonly rpId: string;
  readonly expectedOrigin: string;
  readonly challengeTtlMs?: number;
}

export interface WebAuthnRegistrationChallenge {
  readonly challengeBase64Url: string;
  readonly rpId: string;
  readonly expiresAtMs: number;
}

export interface WebAuthnRegistrationProtocolResult {
  readonly verified: boolean;
  readonly credential?: {
    readonly id: string;
    readonly publicKey: Uint8Array; // COSE-encoded credential public key
    readonly counter: number;
    readonly transports?: readonly string[];
  };
  readonly userVerified: boolean;
}

export interface WebAuthnAssertionProtocolResult {
  readonly verified: boolean;
  readonly newCounter: number;
  readonly userVerified: boolean;
}

/**
 * Implement these functions using a maintained WebAuthn server library.
 * They must validate the complete browser response, including client data,
 * RP ID hash, authenticator data, attestation/signature and user verification.
 */
export interface WebAuthnProtocolVerifier {
  verifyRegistration(input: {
    readonly response: unknown;
    readonly expectedChallenge: string;
    readonly expectedOrigin: string;
    readonly expectedRPID: string;
    readonly requireUserVerification: true;
  }): Promise<WebAuthnRegistrationProtocolResult>;

  verifyAssertion(input: {
    readonly response: unknown;
    readonly expectedChallenge: string;
    readonly expectedOrigin: string;
    readonly expectedRPID: string;
    readonly credential: {
      readonly id: string;
      readonly publicKey: Uint8Array;
      readonly counter: number;
      readonly transports?: readonly string[];
    };
    readonly requireUserVerification: true;
  }): Promise<WebAuthnAssertionProtocolResult>;
}

export interface VerifyWebAuthnRegistrationInput {
  readonly expectedChallengeBase64Url: string;
  readonly challengeExpiresAtMs: number;
  /** Complete RegistrationResponseJSON from @simplewebauthn/browser. */
  readonly response: unknown;
}

export interface VerifiedWebAuthnCredential {
  readonly credentialId: string;
  readonly credentialPublicKeyBase64Url: string;
  readonly signCount: number;
  readonly userVerified: true;
  readonly transports: readonly string[];
}

export interface VerifyWebAuthnAssertionInput {
  readonly expectedChallengeBase64Url: string;
  readonly challengeExpiresAtMs: number;
  readonly credentialId: string;
  readonly storedCredentialPublicKeyBase64Url: string;
  readonly previousSignCount: number;
  readonly transports?: readonly string[];
  /** Complete AuthenticationResponseJSON from @simplewebauthn/browser. */
  readonly response: unknown;
}

export interface VerifiedWebAuthnAssertion {
  readonly nextSignCount: number;
  readonly userVerified: true;
}

const DEFAULT_CHALLENGE_TTL_MS = 5 * 60 * 1000;
const MAX_CHALLENGE_TTL_MS = 10 * 60 * 1000;

function validateConfig(config: WebAuthnConfig): void {
  const rpId = config.rpId.trim();
  const origin = config.expectedOrigin.trim();

  if (
    rpId.length === 0 ||
    rpId.length > 253 ||
    /[/:\s]/.test(rpId) ||
    rpId.includes('..')
  ) {
    throw new ApplicationError('VALIDATION_FAILED', 'Invalid WebAuthn relying-party ID');
  }

  let parsedOrigin: URL;
  try {
    parsedOrigin = new URL(origin);
  } catch {
    throw new ApplicationError('VALIDATION_FAILED', 'Invalid WebAuthn expected origin');
  }

  const rpMatchesOrigin =
    parsedOrigin.hostname === rpId || parsedOrigin.hostname.endsWith(`.${rpId}`);
  if (
    parsedOrigin.origin !== origin ||
    !rpMatchesOrigin ||
    (parsedOrigin.protocol !== 'https:' &&
      !(parsedOrigin.protocol === 'http:' && parsedOrigin.hostname === 'localhost'))
  ) {
    throw new ApplicationError('VALIDATION_FAILED', 'WebAuthn origin must be HTTPS (or localhost)');
  }

  if (config.challengeTtlMs !== undefined &&
      (!Number.isSafeInteger(config.challengeTtlMs) ||
       config.challengeTtlMs < 1_000 ||
       config.challengeTtlMs > MAX_CHALLENGE_TTL_MS)) {
    throw new ApplicationError('VALIDATION_FAILED', 'Invalid WebAuthn challenge lifetime');
  }
}

function validateChallenge(challenge: string, expiresAtMs: number, nowMs: number): void {
  if (
    typeof challenge !== 'string' ||
    !/^[A-Za-z0-9_-]{32,128}$/.test(challenge) ||
    !Number.isSafeInteger(expiresAtMs)
  ) {
    throw new ApplicationError('VALIDATION_FAILED', 'Invalid WebAuthn challenge');
  }

  if (nowMs >= expiresAtMs) {
    throw new ApplicationError('CONFLICT_STATE', 'WebAuthn challenge expired');
  }
}

function encodePublicKey(publicKey: Uint8Array): string {
  if (!(publicKey instanceof Uint8Array) || publicKey.length < 32 || publicKey.length > 4_096) {
    throw new ApplicationError('VALIDATION_FAILED', 'WebAuthn verifier returned an invalid public key');
  }
  return Buffer.from(publicKey).toString('base64url');
}

function validateCredentialId(credentialId: string): string {
  if (
    typeof credentialId !== 'string' ||
    credentialId.length < 8 ||
    credentialId.length > 1_024 ||
    !/^[A-Za-z0-9_-]+$/.test(credentialId)
  ) {
    throw new ApplicationError('VALIDATION_FAILED', 'Invalid WebAuthn credential ID');
  }
  return credentialId;
}

export function createWebAuthnProvider(
  config: WebAuthnConfig,
  verifier: WebAuthnProtocolVerifier,
  nowMs: () => number = () => Date.now(),
) {
  validateConfig(config);

  if (
    !verifier ||
    typeof verifier.verifyRegistration !== 'function' ||
    typeof verifier.verifyAssertion !== 'function'
  ) {
    throw new ApplicationError('VALIDATION_FAILED', 'A trusted WebAuthn protocol verifier is required');
  }

  const challengeTtlMs = config.challengeTtlMs ?? DEFAULT_CHALLENGE_TTL_MS;

  return {
    issueChallenge(): WebAuthnRegistrationChallenge {
      return Object.freeze({
        challengeBase64Url: randomBytes(32).toString('base64url'),
        rpId: config.rpId,
        expiresAtMs: nowMs() + challengeTtlMs,
      });
    },

    async verifyRegistration(
      input: VerifyWebAuthnRegistrationInput,
    ): Promise<VerifiedWebAuthnCredential> {
      validateChallenge(input.expectedChallengeBase64Url, input.challengeExpiresAtMs, nowMs());

      let result: WebAuthnRegistrationProtocolResult;
      try {
        result = await verifier.verifyRegistration({
          response: input.response,
          expectedChallenge: input.expectedChallengeBase64Url,
          expectedOrigin: config.expectedOrigin,
          expectedRPID: config.rpId,
          requireUserVerification: true,
        });
      } catch {
        throw new ApplicationError('FORBIDDEN', 'WebAuthn registration verification failed');
      }

      if (!result.verified || !result.credential || result.userVerified !== true) {
        throw new ApplicationError('FORBIDDEN', 'WebAuthn registration was not verified');
      }

      const credentialId = validateCredentialId(result.credential.id);
      if (!Number.isSafeInteger(result.credential.counter) || result.credential.counter < 0) {
        throw new ApplicationError('VALIDATION_FAILED', 'Invalid WebAuthn signature counter');
      }

      const transports = (result.credential.transports ?? []).filter(
        (transport): transport is string =>
          typeof transport === 'string' &&
          ['usb', 'nfc', 'ble', 'internal', 'hybrid'].includes(transport),
      );

      return Object.freeze({
        credentialId,
        credentialPublicKeyBase64Url: encodePublicKey(result.credential.publicKey),
        signCount: result.credential.counter,
        userVerified: true,
        transports: Object.freeze([...new Set(transports)]),
      });
    },

    async verifyAssertion(
      input: VerifyWebAuthnAssertionInput,
    ): Promise<VerifiedWebAuthnAssertion> {
      validateChallenge(input.expectedChallengeBase64Url, input.challengeExpiresAtMs, nowMs());

      const credentialId = validateCredentialId(input.credentialId);
      if (
        !Number.isSafeInteger(input.previousSignCount) ||
        input.previousSignCount < 0
      ) {
        throw new ApplicationError('VALIDATION_FAILED', 'Invalid stored WebAuthn signature counter');
      }

      let publicKey: Buffer;
      try {
        publicKey = Buffer.from(input.storedCredentialPublicKeyBase64Url, 'base64url');
      } catch {
        throw new ApplicationError('VALIDATION_FAILED', 'Invalid stored WebAuthn public key');
      }

      if (publicKey.length < 32 || publicKey.length > 4_096) {
        throw new ApplicationError('VALIDATION_FAILED', 'Invalid stored WebAuthn public key');
      }

      let result: WebAuthnAssertionProtocolResult;
      try {
        result = await verifier.verifyAssertion({
          response: input.response,
          expectedChallenge: input.expectedChallengeBase64Url,
          expectedOrigin: config.expectedOrigin,
          expectedRPID: config.rpId,
          credential: {
            id: credentialId,
            publicKey: new Uint8Array(publicKey),
            counter: input.previousSignCount,
            transports: input.transports,
          },
          requireUserVerification: true,
        });
      } catch {
        throw new ApplicationError('FORBIDDEN', 'WebAuthn assertion verification failed');
      }

      if (!result.verified || result.userVerified !== true) {
        throw new ApplicationError('FORBIDDEN', 'WebAuthn assertion was not verified');
      }

      if (!Number.isSafeInteger(result.newCounter) || result.newCounter < 0) {
        throw new ApplicationError('VALIDATION_FAILED', 'Invalid WebAuthn signature counter');
      }

      // Authenticators may legitimately use a zero counter. The protocol
      // verifier is responsible for standards-compliant counter semantics.
      return Object.freeze({
        nextSignCount: result.newCounter,
        userVerified: true,
      });
    },
  };
}
