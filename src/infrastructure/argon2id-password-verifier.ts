import { argon2Verify } from 'hash-wasm';
import type { StaffPasswordHashVerifier } from '../../shared-kernel/staff-credentials.ts';

const ENCODED_ARGON2ID = /^\$argon2id\$v=19\$m=(\d+),t=(\d+),p=(\d+)\$([A-Za-z0-9+/]+={0,2})\$([A-Za-z0-9+/]+={0,2})$/;

/**
 * Portable Argon2id verifier backed by WebAssembly (no native addon).
 * Bounds encoded parameters before verification so a corrupted database hash
 * cannot request unbounded memory or CPU from the API process.
 */
export class HashWasmArgon2idPasswordVerifier implements StaffPasswordHashVerifier {
  async verify(password: string, encodedHash: string): Promise<boolean> {
    if (typeof password !== 'string' || password.length === 0 || password.length > 1024
      || typeof encodedHash !== 'string' || encodedHash.length > 512) return false;

    const match = ENCODED_ARGON2ID.exec(encodedHash);
    if (!match) return false;

    const memoryKiB = Number(match[1]);
    const iterations = Number(match[2]);
    const parallelism = Number(match[3]);
    const salt = Buffer.from(match[4]!, 'base64');
    const digest = Buffer.from(match[5]!, 'base64');

    if (!Number.isSafeInteger(memoryKiB) || memoryKiB < 19_456 || memoryKiB > 262_144
      || !Number.isSafeInteger(iterations) || iterations < 2 || iterations > 5
      || !Number.isSafeInteger(parallelism) || parallelism < 1 || parallelism > 4
      || salt.length < 16 || salt.length > 64 || digest.length < 32 || digest.length > 64
      || salt.toString('base64').replace(/=+$/, '') !== match[4]!.replace(/=+$/, '')
      || digest.toString('base64').replace(/=+$/, '') !== match[5]!.replace(/=+$/, '')) {
      return false;
    }

    try {
      return await argon2Verify({ password, hash: encodedHash });
    } catch {
      return false;
    }
  }
}
