import { randomBytes } from 'node:crypto';
import { argon2id } from 'hash-wasm';
import type { ManagerPinHasher } from '../../application/manager-registration-service.ts';
import { ApplicationError } from '../../shared-kernel/errors.ts';

/** Hashes the dedicated Vyora PIN with the same bounded Argon2id profile used by staff credentials. */
export class HashWasmManagerPinHasher implements ManagerPinHasher {
  async hash(pin: string): Promise<string> {
    if (typeof pin !== 'string' || !/^\d{4,6}$/.test(pin)) {
      throw new ApplicationError('VALIDATION_FAILED', 'Vyora PIN must contain 4 to 6 digits.');
    }
    try {
      return String(await argon2id({
        password: pin,
        salt: randomBytes(16),
        parallelism: 1,
        iterations: 2,
        memorySize: 19_456,
        hashLength: 32,
        outputType: 'encoded',
      }));
    } catch {
      throw new ApplicationError('INTERNAL', 'Vyora PIN could not be secured.');
    }
  }
}
