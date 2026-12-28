import type { QueryResultRow } from 'pg';
import type { Database, SqlExecutor } from './database.ts';
import { ApplicationError } from '../../shared-kernel/errors.ts';
import type {
  GuestSessionsRepository, GuestSessionStatus, GuestServiceUnitSession,
  ServiceUnit, ServiceUnitStatus, ServiceUnitType,
} from '../../guest-sessions/guest-sessions.ts';

interface ServiceUnitRow extends QueryResultRow {
  tenant_id: string; outlet_id: string; service_unit_id: string; unit_type: string;
  display_name: string; status: string; created_at: Date | string; updated_at: Date | string;
}
interface GuestSessionRow extends QueryResultRow {
  tenant_id: string; outlet_id: string; service_unit_id: string; service_unit_session_id: string;
  status: string; opened_at: Date | string; closed_at: Date | string | null;
}
const UNIT_COLUMNS = 'tenant_id, outlet_id, service_unit_id, unit_type, display_name, status, created_at, updated_at';
const SESSION_COLUMNS = 'tenant_id, outlet_id, service_unit_id, service_unit_session_id, status, opened_at, closed_at';

function requiredString(value: unknown, field: string): string {
  if (typeof value !== 'string' || value.trim().length === 0) {
    throw new ApplicationError('INTERNAL', 'Database returned an invalid ' + field + '.');
  }
  return value;
}
function toDate(value: Date | string, field: string): Date {
  const date = value instanceof Date ? new Date(value.getTime()) : new Date(value);
  if (!Number.isFinite(date.getTime())) throw new ApplicationError('INTERNAL', 'Database returned an invalid ' + field + '.');
  return date;
}
function mapUnit(row: ServiceUnitRow): ServiceUnit {
  if (row.unit_type !== 'TABLE' || (row.status !== 'ACTIVE' && row.status !== 'INACTIVE')) {
    throw new ApplicationError('INTERNAL', 'Database returned an unsupported service unit state.');
  }
  const displayName = requiredString(row.display_name, 'service unit name');
  if (displayName.trim().length < 1 || displayName.length > 120) {
    throw new ApplicationError('INTERNAL', 'Database returned an invalid service unit name.');
  }
  return Object.freeze({
    tenantId: requiredString(row.tenant_id, 'tenant ID'),
    outletId: requiredString(row.outlet_id, 'outlet ID'),
    serviceUnitId: requiredString(row.service_unit_id, 'service unit ID'),
    unitType: row.unit_type as ServiceUnitType, displayName,
    status: row.status as ServiceUnitStatus,
    createdAt: toDate(row.created_at, 'service unit creation time'),
    updatedAt: toDate(row.updated_at, 'service unit update time'),
  });
}
function mapSession(row: GuestSessionRow): GuestServiceUnitSession {
  if (row.status !== 'OPEN' && row.status !== 'CLOSED') {
    throw new ApplicationError('INTERNAL', 'Database returned an invalid guest session status.');
  }
  const openedAt = toDate(row.opened_at, 'guest session opening time');
  const closedAt = row.closed_at === null ? null : toDate(row.closed_at, 'guest session closing time');
  if ((row.status === 'OPEN' && closedAt !== null)
    || (row.status === 'CLOSED' && (closedAt === null || closedAt.getTime() < openedAt.getTime()))) {
    throw new ApplicationError('INTERNAL', 'Database returned an inconsistent guest session state.');
  }
  return Object.freeze({
    tenantId: requiredString(row.tenant_id, 'tenant ID'),
    outletId: requiredString(row.outlet_id, 'outlet ID'),
    serviceUnitId: requiredString(row.service_unit_id, 'service unit ID'),
    serviceUnitSessionId: requiredString(row.service_unit_session_id, 'guest session ID'),
    status: row.status as GuestSessionStatus, openedAt, closedAt,
  });
}
function first<T>(rows: readonly T[]): T | null { return rows[0] ?? null; }
function isUniqueViolation(error: unknown): boolean {
  return typeof error === 'object' && error !== null && 'code' in error
    && (error as { code?: unknown }).code === '23505';
}

/** PostgreSQL persistence for TABLE service units and guest sessions.
 * Session rows are ownership references, not proof of QR authenticity or guest identity.
 */
export class PostgresGuestSessionsRepository implements GuestSessionsRepository {
  constructor(private readonly database: Database) {}

  async createServiceUnit(input: {
    readonly tenantId: string; readonly outletId: string; readonly serviceUnitId: string;
    readonly unitType: ServiceUnitType; readonly displayName: string; readonly createdAt: Date;
  }): Promise<ServiceUnit> {
    if (input.unitType !== 'TABLE') throw new ApplicationError('VALIDATION_FAILED', 'Only TABLE service units are enabled.');
    const result = await this.database.query<ServiceUnitRow>(
      `INSERT INTO service_units (tenant_id, outlet_id, service_unit_id, unit_type, display_name, created_at, updated_at)
       VALUES ($1, $2, $3, $4, $5, $6, $6) RETURNING ${UNIT_COLUMNS}`,
      [input.tenantId, input.outletId, input.serviceUnitId, input.unitType, input.displayName, input.createdAt],
    );
    const row = first(result.rows);
    if (!row) throw new ApplicationError('INTERNAL', 'Service unit creation returned no record.');
    return mapUnit(row);
  }

  async listServiceUnits(tenantId: string, outletId: string): Promise<readonly ServiceUnit[]> {
    const result = await this.database.query<ServiceUnitRow>(
      `SELECT ${UNIT_COLUMNS} FROM service_units
       WHERE tenant_id = $1 AND outlet_id = $2
       ORDER BY display_name ASC, service_unit_id ASC`, [tenantId, outletId],
    );
    return Object.freeze(result.rows.map(mapUnit));
  }

  async findServiceUnit(tenantId: string, outletId: string, serviceUnitId: string): Promise<ServiceUnit | null> {
    const result = await this.database.query<ServiceUnitRow>(
      `SELECT ${UNIT_COLUMNS} FROM service_units
       WHERE tenant_id = $1 AND outlet_id = $2 AND service_unit_id = $3`,
      [tenantId, outletId, serviceUnitId],
    );
    const row = first(result.rows);
    return row ? mapUnit(row) : null;
  }

  async openSession(input: {
    readonly tenantId: string; readonly outletId: string; readonly serviceUnitId: string;
    readonly serviceUnitSessionId: string; readonly openedAt: Date;
  }): Promise<GuestServiceUnitSession | null> {
    try {
      return await this.database.transaction(async (tx: SqlExecutor) => {
        const unitResult = await tx.query<ServiceUnitRow>(
          `SELECT ${UNIT_COLUMNS} FROM service_units
           WHERE tenant_id = $1 AND outlet_id = $2 AND service_unit_id = $3 FOR UPDATE`,
          [input.tenantId, input.outletId, input.serviceUnitId],
        );
        const unit = first(unitResult.rows);
        if (!unit) return null;
        const mapped = mapUnit(unit);
        if (mapped.status !== 'ACTIVE' || mapped.unitType !== 'TABLE') return null;
        const inserted = await tx.query<GuestSessionRow>(
          `INSERT INTO service_unit_sessions
             (tenant_id, outlet_id, service_unit_id, service_unit_session_id, status, opened_at)
           VALUES ($1, $2, $3, $4, 'OPEN', $5)
           ON CONFLICT (tenant_id, outlet_id, service_unit_id) WHERE status = 'OPEN' DO NOTHING
           RETURNING ${SESSION_COLUMNS}`,
          [input.tenantId, input.outletId, input.serviceUnitId, input.serviceUnitSessionId, input.openedAt],
        );
        const row = first(inserted.rows);
        return row ? mapSession(row) : null;
      });
    } catch (error) {
      if (isUniqueViolation(error)) return null;
      throw error;
    }
  }

  async findSession(tenantId: string, outletId: string, serviceUnitSessionId: string): Promise<GuestServiceUnitSession | null> {
    const result = await this.database.query<GuestSessionRow>(
      `SELECT ${SESSION_COLUMNS} FROM service_unit_sessions
       WHERE tenant_id = $1 AND outlet_id = $2 AND service_unit_session_id = $3`,
      [tenantId, outletId, serviceUnitSessionId],
    );
    const row = first(result.rows);
    return row ? mapSession(row) : null;
  }

  async findOpenSession(tenantId: string, outletId: string, serviceUnitId: string): Promise<GuestServiceUnitSession | null> {
    const result = await this.database.query<GuestSessionRow>(
      `SELECT ${SESSION_COLUMNS} FROM service_unit_sessions
       WHERE tenant_id = $1 AND outlet_id = $2 AND service_unit_id = $3 AND status = 'OPEN'`,
      [tenantId, outletId, serviceUnitId],
    );
    const row = first(result.rows);
    return row ? mapSession(row) : null;
  }

  async closeSession(input: {
    readonly tenantId: string; readonly outletId: string; readonly serviceUnitId: string;
    readonly serviceUnitSessionId: string; readonly closedAt: Date;
  }): Promise<GuestServiceUnitSession | null> {
    const result = await this.database.query<GuestSessionRow>(
      `UPDATE service_unit_sessions SET status = 'CLOSED', closed_at = $5
       WHERE tenant_id = $1 AND outlet_id = $2 AND service_unit_id = $3
         AND service_unit_session_id = $4 AND status = 'OPEN' AND $5 >= opened_at
       RETURNING ${SESSION_COLUMNS}`,
      [input.tenantId, input.outletId, input.serviceUnitId, input.serviceUnitSessionId, input.closedAt],
    );
    const row = first(result.rows);
    return row ? mapSession(row) : null;
  }
}
