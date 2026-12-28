import { createHash, randomUUID } from 'node:crypto';
import { ApplicationError } from '../shared-kernel/errors.ts';
import type { GuestServiceUnitSession, GuestSessionsRepository } from './guest-sessions.ts';
import { createGuestSessionToken } from './guest-session-tokens.ts';

export interface ActiveGuestQrCredential {
  readonly credentialId: string;
  readonly tenantId: string;
  readonly outletId: string;
  readonly serviceUnitId: string;
  readonly status: 'ACTIVE' | 'REVOKED';
}

export interface GuestQrCredentialReader {
  findActiveByHash(credentialHash: string): Promise<ActiveGuestQrCredential | null>;
}

export interface GuestSessionInitializationResult {
  readonly token: string;
  readonly expiresAt: Date;
  readonly serviceUnitId: string;
  readonly serviceUnitSessionId: string;
}

const QR_SECRET_BYTES = 32;
const QR_SECRET_PATTERN = /^[A-Za-z0-9_-]{43}$/;
const TOKEN_TTL_MS = 5 * 60 * 1000;

function parseQrSecret(value: unknown): string {
  if (typeof value !== 'string' || !QR_SECRET_PATTERN.test(value)) {
    throw new ApplicationError('NOT_FOUND', 'This table QR code is invalid or unavailable.');
  }
  const decoded = Buffer.from(value, 'base64url');
  if (decoded.length !== QR_SECRET_BYTES || decoded.toString('base64url') !== value) {
    throw new ApplicationError('NOT_FOUND', 'This table QR code is invalid or unavailable.');
  }
  return value;
}

function validNow(value: Date): Date {
  if (!(value instanceof Date) || !Number.isFinite(value.getTime())) {
    throw new ApplicationError('INTERNAL', 'Guest session initialization time is unavailable.');
  }
  return new Date(value.getTime());
}

/**
 * Resolves a high-entropy static QR credential, obtains the current OPEN table
 * session (creating one if necessary), and issues a short-lived signed token.
 *
 * This is an initialization boundary only. Every later guest request must
 * verify the token and re-check that its referenced session remains OPEN.
 */
export class GuestSessionInitializationService {
  private readonly qrCredentials: GuestQrCredentialReader;
  private readonly sessions: Pick<GuestSessionsRepository,
    'findServiceUnit' | 'findOpenSession' | 'openSession'>;
  private readonly signingSecret: Buffer;
  private readonly now: () => Date;

  constructor(
    qrCredentials: GuestQrCredentialReader,
    sessions: Pick<GuestSessionsRepository, 'findServiceUnit' | 'findOpenSession' | 'openSession'>,
    signingSecret: string | Uint8Array,
    now: () => Date = () => new Date(),
  ) {
    this.qrCredentials = qrCredentials;
    this.sessions = sessions;
    this.signingSecret = typeof signingSecret === 'string'
      ? Buffer.from(signingSecret, 'utf8')
      : Buffer.from(signingSecret);
    if (this.signingSecret.length < 32) {
      throw new TypeError('The guest-session signing secret must contain at least 32 bytes.');
    }
    this.now = now;
  }

  async initialize(rawQrSecret: string): Promise<GuestSessionInitializationResult> {
    parseQrSecret(rawQrSecret);
    const credentialHash = createHash('sha256').update(rawQrSecret, 'utf8').digest('hex');
    const credential = await this.qrCredentials.findActiveByHash(credentialHash);
    if (!credential || credential.status !== 'ACTIVE') {
      throw new ApplicationError('NOT_FOUND', 'This table QR code is invalid or unavailable.');
    }

    const table = await this.sessions.findServiceUnit(
      credential.tenantId,
      credential.outletId,
      credential.serviceUnitId,
    );
    if (!table || table.status !== 'ACTIVE' || table.unitType !== 'TABLE') {
      throw new ApplicationError('NOT_FOUND', 'This table QR code is invalid or unavailable.');
    }

    const initializedAt = validNow(this.now());

    let session: GuestServiceUnitSession | null = await this.sessions.findOpenSession(
      credential.tenantId,
      credential.outletId,
      credential.serviceUnitId,
    );

    if (!session) {
      session = await this.sessions.openSession({
        tenantId: credential.tenantId,
        outletId: credential.outletId,
        serviceUnitId: credential.serviceUnitId,
        serviceUnitSessionId: randomUUID(),
        openedAt: initializedAt,
      });

      // Another initializer may have opened the table session after our read.
      if (!session) {
        session = await this.sessions.findOpenSession(
          credential.tenantId,
          credential.outletId,
          credential.serviceUnitId,
        );
      }
    }

    if (!session || session.status !== 'OPEN'
      || session.tenantId !== credential.tenantId
      || session.outletId !== credential.outletId
      || session.serviceUnitId !== credential.serviceUnitId) {
      throw new ApplicationError('CONFLICT_STATE', 'A guest session could not be initialized. Please try again.');
    }

    const issuedAt = initializedAt.getTime();
    const token = createGuestSessionToken({
      tenantId: credential.tenantId,
      outletId: credential.outletId,
      serviceUnitId: credential.serviceUnitId,
      serviceUnitSessionId: session.serviceUnitSessionId,
      ttlMs: TOKEN_TTL_MS,
    }, this.signingSecret, issuedAt);

    return Object.freeze({
      token,
      expiresAt: new Date(issuedAt + TOKEN_TTL_MS),
      serviceUnitId: credential.serviceUnitId,
      serviceUnitSessionId: session.serviceUnitSessionId,
    });
  }
}
