import type { QueryResultRow } from 'pg';
import type { Database } from './database.ts';
import { ApplicationError } from '../../shared-kernel/errors.ts';
import type {
  ActiveStaffBindingReader,
  ActiveShiftReader,
} from '../../shared-kernel/identity-context-resolver.ts';

interface BindingRow extends QueryResultRow {
  tenant_id: string;
  outlet_id: string;
  role: string;
  authorization_version: string | number;
}

interface ShiftRow extends QueryResultRow {
  shift_id: string;
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

function requireUuid(value: unknown, label: string): asserts value is string {
  if (typeof value !== 'string' || !UUID.test(value)) {
    throw new ApplicationError('VALIDATION_FAILED', `Invalid ${label}.`);
  }
}

function mapAuthorizationVersion(value: string | number): number {
  const version = typeof value === 'number' ? value : Number(value);
  if (!Number.isSafeInteger(version) || version < 1) {
    throw new ApplicationError('INTERNAL', 'Database returned an invalid authorization version.');
  }
  return version;
}

/**
 * PostgreSQL readers used by the per-request staff context resolver.
 * Every binding is re-read from active account, tenant, outlet and membership
 * records. Shift lookup is scoped to the same account, tenant and outlet.
 */
export class PostgresStaffContextRepository
implements ActiveStaffBindingReader, ActiveShiftReader {
  private readonly database: Database;

  constructor(database: Database) {
    this.database = database;
  }

  async findActiveBinding(input: {
    readonly accountId: string;
    readonly outletSelector: string;
  }): Promise<{
    readonly tenantId: string;
    readonly outletId: string;
    readonly role: unknown;
    readonly authorizationVersion: number;
  } | null> {
    requireUuid(input?.accountId, 'staff account identifier');
    requireUuid(input?.outletSelector, 'outlet selector');

    const result = await this.database.query<BindingRow>(
      `SELECT m.tenant_id, m.outlet_id, m.role, m.authorization_version
       FROM staff_outlet_memberships AS m
       INNER JOIN staff_accounts AS a
         ON a.tenant_id = m.tenant_id AND a.account_id = m.account_id
       INNER JOIN tenants AS t
         ON t.tenant_id = m.tenant_id
       INNER JOIN outlets AS o
         ON o.tenant_id = m.tenant_id AND o.outlet_id = m.outlet_id
       WHERE m.account_id = $1
         AND m.outlet_id = $2
         AND m.status = 'ACTIVE'
         AND a.status = 'ACTIVE'
         AND t.status = 'ACTIVE'
         AND o.status = 'ACTIVE'
       LIMIT 2`,
      [input.accountId, input.outletSelector],
    );

    if (result.rows.length > 1) {
      throw new ApplicationError('INTERNAL', 'Staff outlet binding uniqueness was violated.');
    }
    const row = result.rows[0];
    if (!row) return null;

    if (
      typeof row.tenant_id !== 'string' || !UUID.test(row.tenant_id) ||
      typeof row.outlet_id !== 'string' || !UUID.test(row.outlet_id) ||
      typeof row.role !== 'string'
    ) {
      throw new ApplicationError('INTERNAL', 'Database returned an invalid staff outlet binding.');
    }

    return Object.freeze({
      tenantId: row.tenant_id,
      outletId: row.outlet_id,
      role: row.role,
      authorizationVersion: mapAuthorizationVersion(row.authorization_version),
    });
  }

  async findActiveShift(input: {
    readonly accountId: string;
    readonly tenantId: string;
    readonly outletId: string;
    readonly at: number;
  }): Promise<{ readonly shiftId: string } | null> {
    requireUuid(input?.accountId, 'staff account identifier');
    requireUuid(input?.tenantId, 'tenant identifier');
    requireUuid(input?.outletId, 'outlet identifier');
    if (
      !Number.isSafeInteger(input.at) || input.at < 0 ||
      !Number.isFinite(new Date(input.at).getTime())
    ) {
      throw new ApplicationError('VALIDATION_FAILED', 'Invalid shift verification timestamp.');
    }

    const result = await this.database.query<ShiftRow>(
      `SELECT shift_id
       FROM staff_shifts
       WHERE tenant_id = $1
         AND outlet_id = $2
         AND account_id = $3
         AND status = 'ACTIVE'
         AND started_at <= $4
         AND ended_at IS NULL
       LIMIT 2`,
      [input.tenantId, input.outletId, input.accountId, new Date(input.at)],
    );

    if (result.rows.length > 1) {
      throw new ApplicationError('INTERNAL', 'Active staff shift uniqueness was violated.');
    }
    const row = result.rows[0];
    if (!row) return null;
    if (typeof row.shift_id !== 'string' || !UUID.test(row.shift_id)) {
      throw new ApplicationError('INTERNAL', 'Database returned an invalid active shift.');
    }
    return Object.freeze({ shiftId: row.shift_id });
  }
}
