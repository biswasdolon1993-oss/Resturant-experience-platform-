import { createHmac, randomBytes, randomInt } from 'node:crypto';
import { argon2id } from 'hash-wasm';
import { HashWasmArgon2idPasswordVerifier } from './argon2id-password-verifier.ts';
import type { StaffIdRegistryCrypto } from '../staff-identity/staff-id-registry.ts';

const verifier = new HashWasmArgon2idPasswordVerifier();
const SECRET_PATTERN = /^[A-Za-z0-9_-]{32}$/;

export class NativeStaffIdRegistryCrypto implements StaffIdRegistryCrypto {
  private readonly hmacKey: Buffer;

  constructor(secret: string) {
    if (typeof secret !== 'string' || Buffer.byteLength(secret, 'utf8') < 32) {
      throw new TypeError('STAFF_ID_HMAC_SECRET must contain at least 32 bytes.');
    }
    this.hmacKey = Buffer.from(secret, 'utf8');
  }

  fingerprint(input: { readonly tenantId: string; readonly identifier: string }): string {
    if (!/^[0-9a-f-]{36}$/i.test(input.tenantId) ||
        typeof input.identifier !== 'string' || input.identifier.length < 1 || input.identifier.length > 128) {
      throw new TypeError('Invalid Staff ID fingerprint input.');
    }
    const canonical = input.identifier.trim().normalize('NFKC').toUpperCase();
    return createHmac('sha256', this.hmacKey)
      .update('vyora:staff-id-registry:v1\0')
      .update(input.tenantId.toLowerCase())
      .update('\0')
      .update(canonical)
      .digest('hex');
  }

  createStaffIdentifier(input: { readonly firstName: string; readonly suffix: number }): string {
    if (!/^[A-Z]{2,16}$/.test(input.firstName) ||
        !Number.isInteger(input.suffix) || input.suffix < 0 || input.suffix > 99) {
      throw new TypeError('Invalid Staff ID components.');
    }
    return input.firstName + '-' + String(input.suffix).padStart(2, '0');
  }

  createOwnerActivationIdentifier(): string {
    return 'VYO-OWN-' + randomBytes(12).toString('hex').toUpperCase();
  }

  createActivationSecret(): string {
    return randomBytes(24).toString('base64url');
  }

  async hashActivationSecret(secret: string): Promise<string> {
    if (typeof secret !== 'string' || !SECRET_PATTERN.test(secret)) {
      throw new TypeError('Activation secret must contain 192 bits of URL-safe random material.');
    }
    return String(await argon2id({
      password: secret,
      salt: randomBytes(16),
      parallelism: 1,
      iterations: 2,
      memorySize: 19_456,
      hashLength: 32,
      outputType: 'encoded',
    }));
  }

  async verifyActivationSecret(secret: string, encodedHash: string): Promise<boolean> {
    if (typeof secret !== 'string' || !SECRET_PATTERN.test(secret) ||
        typeof encodedHash !== 'string' || encodedHash.length > 512) return false;
    return verifier.verify(secret, encodedHash);
  }
}
