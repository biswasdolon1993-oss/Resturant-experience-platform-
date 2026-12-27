import type { QueryResultRow } from 'pg';
import type { Database, SqlExecutor } from './database.ts';
import { ApplicationError } from '../../shared-kernel/errors.ts';
import type {
  Outlet,
  OutletStatus,
  Tenant,
  TenantStatus,
  TenancyRepository,
  UpdateOutletInput,
  UpdateTenantInput,
} from '../../tenancy/tenancy.ts';

interface TenantRow extends QueryResultRow {
  tenant_id: string;
  display_name: string;
  status: TenantStatus;
  created_at: Date | string;
  updated_at: Date | string;
}

interface OutletRow extends QueryResultRow {
  tenant_id: string;
  outlet_id: string;
  display_name: string;
  status: OutletStatus;
  created_at: Date | string;
  updated_at: Date | string;
}

function toDate(value: Date | string): Date {
  const date = value instanceof Date ? new Date(value.getTime()) : new Date(value);
  if (Number.isNaN(date.getTime())) {
    throw new ApplicationError('INTERNAL', 'Database returned an invalid timestamp.');
  }
  return date;
}

function mapTenant(row: TenantRow): Tenant {
  return Object.freeze({
    tenantId: row.tenant_id,
    displayName: row.display_name,
    status: row.status,
    createdAt: toDate(row.created_at),
    updatedAt: toDate(row.updated_at),
  });
}

function mapOutlet(row: OutletRow): Outlet {
  return Object.freeze({
    tenantId: row.tenant_id,
    outletId: row.outlet_id,
    displayName: row.display_name,
    status: row.status,
    createdAt: toDate(row.created_at),
    updatedAt: toDate(row.updated_at),
  });
}

const OUTLET_TRANSITIONS: Readonly<Record<OutletStatus, readonly OutletStatus[]>> = {
  ACTIVE: ['ACTIVE', 'SUSPENDED', 'CLOSED'],
  SUSPENDED: ['SUSPENDED', 'ACTIVE', 'CLOSED'],
  CLOSED: ['CLOSED'],
};

function validateOutletTransition(current: OutletStatus, next: OutletStatus): void {
  if (!OUTLET_TRANSITIONS[current].includes(next)) {
    throw new ApplicationError('CONFLICT_STATE', 'The outlet status transition is not allowed.');
  }
}

function requireRow<T>(rows: readonly T[]): T | null {
  return rows.length > 0 ? rows[0] : null;
}

/**
 * PostgreSQL implementation of the tenant-scoped tenancy repository.
 * Tenant IDs are always explicit SQL parameters; callers must pass verified context scope.
 */
export class PostgresTenancyRepository implements TenancyRepository {
  private readonly database: Database;

  constructor(database: Database) {
    this.database = database;
  }

  async createTenant(input: { readonly displayName: string }): Promise<Tenant> {
    const result = await this.database.query<TenantRow>(
      `INSERT INTO tenants (display_name)
       VALUES ($1)
       RETURNING tenant_id, display_name, status, created_at, updated_at`,
      [input.displayName],
    );
    const row = requireRow(result.rows);
    if (!row) throw new ApplicationError('INTERNAL', 'Tenant creation returned no record.');
    return mapTenant(row);
  }

  async findTenant(tenantId: string): Promise<Tenant | null> {
    const result = await this.database.query<TenantRow>(
      `SELECT tenant_id, display_name, status, created_at, updated_at
       FROM tenants
       WHERE tenant_id = $1`,
      [tenantId],
    );
    const row = requireRow(result.rows);
    return row ? mapTenant(row) : null;
  }

  async updateTenant(tenantId: string, input: UpdateTenantInput): Promise<Tenant | null> {
    const fields: string[] = [];
    const values: unknown[] = [];
    if (input.displayName !== undefined) {
      values.push(input.displayName);
      fields.push(`display_name = $${values.length}`);
    }
    if (fields.length === 0) return this.findTenant(tenantId);

    values.push(tenantId);
    const result = await this.database.query<TenantRow>(
      `UPDATE tenants
       SET ${fields.join(', ')}, updated_at = now()
       WHERE tenant_id = $${values.length}
       RETURNING tenant_id, display_name, status, created_at, updated_at`,
      values,
    );
    const row = requireRow(result.rows);
    return row ? mapTenant(row) : null;
  }

  async createOutlet(input: {
    readonly tenantId: string;
    readonly displayName: string;
  }): Promise<Outlet> {
    const result = await this.database.query<OutletRow>(
      `INSERT INTO outlets (tenant_id, display_name)
       VALUES ($1, $2)
       RETURNING tenant_id, outlet_id, display_name, status, created_at, updated_at`,
      [input.tenantId, input.displayName],
    );
    const row = requireRow(result.rows);
    if (!row) throw new ApplicationError('INTERNAL', 'Outlet creation returned no record.');
    return mapOutlet(row);
  }

  async findOutlet(tenantId: string, outletId: string): Promise<Outlet | null> {
    const result = await this.database.query<OutletRow>(
      `SELECT tenant_id, outlet_id, display_name, status, created_at, updated_at
       FROM outlets
       WHERE tenant_id = $1 AND outlet_id = $2`,
      [tenantId, outletId],
    );
    const row = requireRow(result.rows);
    return row ? mapOutlet(row) : null;
  }

  async listOutlets(tenantId: string): Promise<readonly Outlet[]> {
    const result = await this.database.query<OutletRow>(
      `SELECT tenant_id, outlet_id, display_name, status, created_at, updated_at
       FROM outlets
       WHERE tenant_id = $1
       ORDER BY display_name ASC, outlet_id ASC`,
      [tenantId],
    );
    return Object.freeze(result.rows.map(mapOutlet));
  }

  async updateOutlet(
    tenantId: string,
    outletId: string,
    input: UpdateOutletInput,
  ): Promise<Outlet | null> {
    return this.database.transaction(async (transaction: SqlExecutor) => {
      const currentResult = await transaction.query<OutletRow>(
        `SELECT tenant_id, outlet_id, display_name, status, created_at, updated_at
         FROM outlets
         WHERE tenant_id = $1 AND outlet_id = $2
         FOR UPDATE`,
        [tenantId, outletId],
      );
      const currentRow = requireRow(currentResult.rows);
      if (!currentRow) return null;

      if (input.status !== undefined) {
        validateOutletTransition(currentRow.status, input.status);
      }

      const fields: string[] = [];
      const values: unknown[] = [];
      if (input.displayName !== undefined) {
        values.push(input.displayName);
        fields.push(`display_name = $${values.length}`);
      }
      if (input.status !== undefined) {
        values.push(input.status);
        fields.push(`status = $${values.length}`);
      }
      if (fields.length === 0) return mapOutlet(currentRow);

      values.push(tenantId);
      values.push(outletId);
      const updatedResult = await transaction.query<OutletRow>(
        `UPDATE outlets
         SET ${fields.join(', ')}, updated_at = now()
         WHERE tenant_id = $${values.length - 1} AND outlet_id = $${values.length}
         RETURNING tenant_id, outlet_id, display_name, status, created_at, updated_at`,
        values,
      );
      const updatedRow = requireRow(updatedResult.rows);
      return updatedRow ? mapOutlet(updatedRow) : null;
    });
  }
}
