import type { QueryResultRow } from 'pg';
import type { Database, SqlExecutor } from './database.ts';
import { ApplicationError } from '../../shared-kernel/errors.ts';

export type GuestQrCredentialStatus = 'ACTIVE' | 'REVOKED';

export interface GuestQrCredential {
  readonly credentialId: string;
  readonly tenantId: string;
  readonly outletId: string;
  readonly serviceUnitId: string;
  readonly status: GuestQrCredentialStatus;
  readonly createdAt: Date;
  readonly revokedAt: Date | null;
}

export interface CreateGuestQrCredentialInput {
  readonly tenantId: string;
  readonly outletId: string;
  readonly serviceUnitId: string;
  readonly credentialId: string;
  /** Lowercase SHA-256 hex digest only. The raw QR secret must never reach this repository. */
  readonly credentialHash: string;
  readonly createdAt: Date;
}

export interface RotateGuestQrCredentialInput extends CreateGuestQrCredentialInput {
  readonly revokedAt: Date;
}

interface CredentialRow extends QueryResultRow {
  credential_id: string;
  tenant_id: string;
  outlet_id: string;
  service_unit_id: string;
  status: string;
  created_at: Date | string;
  revoked_at: Date | string | null;
}

const CREDENTIAL_COLUMNS =
  'credential_id, tenant_id, outlet_id, service_unit_id, status, created_at, revoked_at';

function requiredString(value: unknown, field: string): string {
  if (typeof value !== 'string' || value.trim().length === 0) {
    throw new ApplicationError('INTERNAL', 'Database returned an invalid ' + field + '.');
  }
  return value;
}

function validInput(input: CreateGuestQrCredentialInput): void {
  for (const [field, value] of [
    ['tenant ID', input?.tenantId],
    ['outlet ID', input?.outletId],
    ['service unit ID', input?.serviceUnitId],
    ['credential ID', input?.credentialId],
  ] as const) {
    if (typeof value !== 'string' || value.trim().length === 0) {
      throw new ApplicationError('VALIDATION_FAILED', 'QR credential ' + field + ' is invalid.');
    }
  }
  if (typeof input.credentialHash !== 'string' || !/^[0-9a-f]{64}$/.test(input.credentialHash)) {
    throw new ApplicationError('VALIDATION_FAILED', 'QR credential hash must be a lowercase SHA-256 hex digest.');
  }
  if (!(input.createdAt instanceof Date) || !Number.isFinite(input.createdAt.getTime())) {
    throw new ApplicationError('VALIDATION_FAILED', 'QR credential creation time is invalid.');
  }
}

function toDate(value: Date | string, field: string): Date {
  const date = value instanceof Date ? new Date(value.getTime()) : new Date(value);
  if (!Number.isFinite(date.getTime())) {
    throw new ApplicationError('INTERNAL', 'Database returned an invalid ' + field + '.');
  }
  return date;
}

function mapCredential(row: CredentialRow): GuestQrCredential {
  if (row.status !== 'ACTIVE' && row.status !== 'REVOKED') {
    throw new ApplicationError('INTERNAL', 'Database returned an invalid QR credential status.');
  }
  const createdAt = toDate(row.created_at, 'QR credential creation time');
  const revokedAt = row.revoked_at === null ? null : toDate(row.revoked_at, 'QR credential revocation time');
  if ((row.status === 'ACTIVE' && revokedAt !== null)
    || (row.status === 'REVOKED' && (revokedAt === null || revokedAt.getTime() < createdAt.getTime()))) {
    throw new ApplicationError('INTERNAL', 'Database returned an inconsistent QR credential state.');
  }
  return Object.freeze({
    credentialId: requiredString(row.credential_id, 'QR credential ID'),
    tenantId: requiredString(row.tenant_id, 'tenant ID'),
    outletId: requiredString(row.outlet_id, 'outlet ID'),
    serviceUnitId: requiredString(row.service_unit_id, 'service unit ID'),
    status: row.status,
    createdAt,
    revokedAt,
  });
}

function first<T>(rows: readonly T[]): T | null {
  return rows[0] ?? null;
}

/**
 * PostgreSQL persistence for table-entry QR credentials.
 * Only credential hashes are persisted or returned; raw QR secrets are never accepted.
 * Guest-session OPEN state must be checked by the separate initialization boundary.
 */
export class PostgresGuestQrCredentialsRepository {
  private readonly database: Database;

  constructor(database: Database) {
    this.database = database;
  }

  async create(input: CreateGuestQrCredentialInput): Promise<GuestQrCredential | null> {
    validInput(input);
    return this.database.transaction(async (tx: SqlExecutor) => {
      const unit = await tx.query(
        `SELECT service_unit_id FROM service_units
         WHERE tenant_id = $1 AND outlet_id = $2 AND service_unit_id = $3
           AND unit_type = 'TABLE' AND status = 'ACTIVE'
         FOR UPDATE`,
        [input.tenantId, input.outletId, input.serviceUnitId],
      );
      if (unit.rows.length === 0) return null;

      const inserted = await tx.query<CredentialRow>(
        `INSERT INTO service_unit_qr_credentials
           (tenant_id, outlet_id, service_unit_id, credential_id, credential_hash, created_at)
         VALUES ($1, $2, $3, $4, $5, $6)
         RETURNING ${CREDENTIAL_COLUMNS}`,
        [input.tenantId, input.outletId, input.serviceUnitId, input.credentialId, input.credentialHash, input.createdAt],
      );
      const row = first(inserted.rows);
      if (!row) throw new ApplicationError('INTERNAL', 'QR credential creation returned no record.');
      return mapCredential(row);
    });
  }

  /** Finds a credential only when both it and its TABLE remain ACTIVE. */
  async findActiveByHash(credentialHash: string): Promise<GuestQrCredential | null> {
    if (typeof credentialHash !== 'string' || !/^[0-9a-f]{64}$/.test(credentialHash)) return null;
    const result = await this.database.query<CredentialRow>(
      `SELECT c.${CREDENTIAL_COLUMNS.replaceAll(', ', ', c.')}
       FROM service_unit_qr_credentials c
       INNER JOIN service_units u
         ON u.tenant_id = c.tenant_id
        AND u.outlet_id = c.outlet_id
        AND u.service_unit_id = c.service_unit_id
       WHERE c.credential_hash = $1
         AND c.status = 'ACTIVE'
         AND u.unit_type = 'TABLE'
         AND u.status = 'ACTIVE'`,
      [credentialHash],
    );
    const row = first(result.rows);
    return row ? mapCredential(row) : null;
  }

  async revoke(input: {
    readonly tenantId: string;
    readonly outletId: string;
    readonly serviceUnitId: string;
    readonly credentialId: string;
    readonly revokedAt: Date;
  }): Promise<GuestQrCredential | null> {
    if (!(input?.revokedAt instanceof Date) || !Number.isFinite(input.revokedAt.getTime())) {
      throw new ApplicationError('VALIDATION_FAILED', 'QR credential revocation time is invalid.');
    }
    for (const value of [input.tenantId, input.outletId, input.serviceUnitId, input.credentialId]) {
      if (typeof value !== 'string' || value.trim().length === 0) {
        throw new ApplicationError('VALIDATION_FAILED', 'QR credential scope is invalid.');
      }
    }
    const result = await this.database.query<CredentialRow>(
      `UPDATE service_unit_qr_credentials
       SET status = 'REVOKED', revoked_at = $5
       WHERE tenant_id = $1 AND outlet_id = $2 AND service_unit_id = $3
         AND credential_id = $4 AND status = 'ACTIVE' AND $5 >= created_at
       RETURNING ${CREDENTIAL_COLUMNS}`,
      [input.tenantId, input.outletId, input.serviceUnitId, input.credentialId, input.revokedAt],
    );
    const row = first(result.rows);
    return row ? mapCredential(row) : null;
  }

  /** Atomically revokes the current active credential and installs its replacement. */
  async rotate(input: RotateGuestQrCredentialInput): Promise<GuestQrCredential | null> {
    validInput(input);
    if (!(input.revokedAt instanceof Date) || !Number.isFinite(input.revokedAt.getTime())
      || input.revokedAt.getTime() < input.createdAt.getTime()) {
      throw new ApplicationError('VALIDATION_FAILED', 'QR credential rotation time is invalid.');
    }
    return this.database.transaction(async (tx: SqlExecutor) => {
      const unit = await tx.query(
        `SELECT service_unit_id FROM service_units
         WHERE tenant_id = $1 AND outlet_id = $2 AND service_unit_id = $3
           AND unit_type = 'TABLE' AND status = 'ACTIVE'
         FOR UPDATE`,
        [input.tenantId, input.outletId, input.serviceUnitId],
      );
      if (unit.rows.length === 0) return null;

      const current = await tx.query<{ credential_id: string; created_at: Date | string }>(
        `SELECT credential_id, created_at FROM service_unit_qr_credentials
         WHERE tenant_id = $1 AND outlet_id = $2 AND service_unit_id = $3
           AND status = 'ACTIVE'
         FOR UPDATE`,
        [input.tenantId, input.outletId, input.serviceUnitId],
      );
      const activeCredential = first(current.rows);
      if (!activeCredential) return null;
      if (input.revokedAt.getTime() < toDate(activeCredential.created_at, 'QR credential creation time').getTime()) {
        throw new ApplicationError('VALIDATION_FAILED', 'QR credential revocation time precedes the active credential.');
      }

      const revoked = await tx.query(
        `UPDATE service_unit_qr_credentials
         SET status = 'REVOKED', revoked_at = $4
         WHERE tenant_id = $1 AND outlet_id = $2 AND service_unit_id = $3
           AND status = 'ACTIVE' AND $4 >= created_at
         RETURNING credential_id`,
        [input.tenantId, input.outletId, input.serviceUnitId, input.revokedAt],
      );
      if (revoked.rows.length !== 1) {
        throw new ApplicationError('CONFLICT_STATE', 'The active QR credential changed during rotation.');
      }

      const inserted = await tx.query<CredentialRow>(
        `INSERT INTO service_unit_qr_credentials
           (tenant_id, outlet_id, service_unit_id, credential_id, credential_hash, created_at)
         VALUES ($1, $2, $3, $4, $5, $6)
         RETURNING ${CREDENTIAL_COLUMNS}`,
        [input.tenantId, input.outletId, input.serviceUnitId, input.credentialId, input.credentialHash, input.createdAt],
      );
      const row = first(inserted.rows);
      if (!row) throw new ApplicationError('INTERNAL', 'QR credential rotation returned no replacement.');
      return mapCredential(row);
    });
  }
}
