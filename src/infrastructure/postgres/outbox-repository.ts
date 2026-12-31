import type { QueryResultRow } from 'pg';
import type { Database, SqlExecutor } from './database.ts';
import { ApplicationError } from '../../shared-kernel/errors.ts';

export type OutboxStatus = 'PENDING' | 'PENDING_REDELIVERY' | 'FAILED_DELIVERY' | 'DELIVERED';

export interface OutboxEventInput {
  readonly tenantId: string;
  readonly outletId: string;
  readonly aggregateType: string;
  readonly aggregateId: string;
  readonly aggregateSequence: number;
  readonly eventType: string;
  readonly payload: Readonly<Record<string, unknown>>;
  readonly createdAt?: Date;
}

export interface OutboxEvent {
  readonly eventId: string;
  readonly tenantId: string;
  readonly outletId: string;
  readonly aggregateType: string;
  readonly aggregateId: string;
  readonly aggregateSequence: number;
  readonly eventType: string;
  readonly payload: Readonly<Record<string, unknown>>;
  readonly status: OutboxStatus;
  readonly attemptCount: number;
  readonly nextAttemptAt: Date | null;
  readonly createdAt: Date;
  readonly lastAttemptAt: Date | null;
  readonly firstFailedAt: Date | null;
  readonly deliveredAt: Date | null;
  readonly lastErrorCode: string | null;
  readonly claimToken: string | null;
  readonly claimExpiresAt: Date | null;
  readonly rowVersion: number;
}

interface OutboxRow extends QueryResultRow {
  event_id: string;
  tenant_id: string;
  outlet_id: string;
  aggregate_type: string;
  aggregate_id: string;
  aggregate_sequence: string | number;
  event_type: string;
  payload: unknown;
  status: string;
  attempt_count: string | number;
  next_attempt_at: Date | string | null;
  created_at: Date | string;
  last_attempt_at: Date | string | null;
  first_failed_at: Date | string | null;
  delivered_at: Date | string | null;
  last_error_code: string | null;
  claim_token: string | null;
  claim_expires_at: Date | string | null;
  row_version: string | number;
}

const RETURNING_COLUMNS = `event_id, tenant_id, outlet_id, aggregate_type, aggregate_id,
  aggregate_sequence, event_type, payload, status, attempt_count, next_attempt_at,
  created_at, last_attempt_at, first_failed_at, delivered_at, last_error_code,
  claim_token, claim_expires_at, row_version`;

function requiredText(value: unknown, field: string, maximum: number): string {
  if (typeof value !== 'string' || value.trim().length === 0 || value.length > maximum) {
    throw new ApplicationError('VALIDATION_FAILED', field + ' is invalid.');
  }
  return value.trim();
}

function positiveInteger(value: unknown, field: string): number {
  if (!Number.isSafeInteger(value) || (value as number) < 1) {
    throw new ApplicationError('VALIDATION_FAILED', field + ' is invalid.');
  }
  return value as number;
}

function nonnegativeInteger(value: unknown, field: string): number {
  const parsed = typeof value === 'number' ? value
    : typeof value === 'string' && /^\d+$/.test(value) ? Number(value) : NaN;
  if (!Number.isSafeInteger(parsed) || parsed < 0) {
    throw new ApplicationError('INTERNAL', 'Database returned invalid ' + field + '.');
  }
  return parsed;
}

function timestamp(value: unknown, field: string): Date {
  const parsed = value instanceof Date ? new Date(value.getTime())
    : typeof value === 'string' ? new Date(value) : new Date(NaN);
  if (!Number.isFinite(parsed.getTime())) {
    throw new ApplicationError('INTERNAL', 'Database returned invalid ' + field + '.');
  }
  return parsed;
}

function nullableTimestamp(value: unknown, field: string): Date | null {
  return value === null ? null : timestamp(value, field);
}

function mapEvent(row: OutboxRow): OutboxEvent {
  if (!['PENDING', 'PENDING_REDELIVERY', 'FAILED_DELIVERY', 'DELIVERED'].includes(row.status)) {
    throw new ApplicationError('INTERNAL', 'Database returned an invalid outbox status.');
  }
  if (typeof row.payload !== 'object' || row.payload === null || Array.isArray(row.payload)) {
    throw new ApplicationError('INTERNAL', 'Database returned an invalid outbox payload.');
  }
  const nextAttemptAt = nullableTimestamp(row.next_attempt_at, 'outbox next-attempt time');
  const createdAt = timestamp(row.created_at, 'outbox creation time');
  const lastAttemptAt = nullableTimestamp(row.last_attempt_at, 'outbox last-attempt time');
  const firstFailedAt = nullableTimestamp(row.first_failed_at, 'outbox first-failure time');
  const deliveredAt = nullableTimestamp(row.delivered_at, 'outbox delivery time');
  const claimExpiresAt = nullableTimestamp(row.claim_expires_at, 'outbox claim expiry');
  const claimToken = row.claim_token;
  if ((claimToken === null) !== (claimExpiresAt === null)) {
    throw new ApplicationError('INTERNAL', 'Database returned an inconsistent outbox lease.');
  }
  const status = row.status as OutboxStatus;
  if ((status === 'FAILED_DELIVERY' || status === 'DELIVERED') && nextAttemptAt !== null) {
    throw new ApplicationError('INTERNAL', 'Database returned an inconsistent outbox schedule.');
  }
  if ((status === 'DELIVERED') !== (deliveredAt !== null)) {
    throw new ApplicationError('INTERNAL', 'Database returned an inconsistent outbox delivery state.');
  }
  return Object.freeze({
    eventId: requiredText(row.event_id, 'Event ID', 64),
    tenantId: requiredText(row.tenant_id, 'Tenant ID', 64),
    outletId: requiredText(row.outlet_id, 'Outlet ID', 64),
    aggregateType: requiredText(row.aggregate_type, 'Aggregate type', 80),
    aggregateId: requiredText(row.aggregate_id, 'Aggregate ID', 64),
    aggregateSequence: positiveInteger(nonnegativeInteger(row.aggregate_sequence, 'aggregate sequence'), 'Aggregate sequence'),
    eventType: requiredText(row.event_type, 'Event type', 120),
    payload: Object.freeze({ ...(row.payload as Record<string, unknown>) }),
    status,
    attemptCount: nonnegativeInteger(row.attempt_count, 'outbox attempt count'),
    nextAttemptAt,
    createdAt,
    lastAttemptAt,
    firstFailedAt,
    deliveredAt,
    lastErrorCode: row.last_error_code,
    claimToken,
    claimExpiresAt,
    rowVersion: positiveInteger(nonnegativeInteger(row.row_version, 'outbox row version'), 'Outbox row version'),
  });
}

function validateDate(value: Date, field: string): Date {
  if (!(value instanceof Date) || !Number.isFinite(value.getTime())) {
    throw new ApplicationError('VALIDATION_FAILED', field + ' is invalid.');
  }
  return new Date(value.getTime());
}

/**
 * PostgreSQL transactional-outbox persistence.
 *
 * append() deliberately accepts the caller's transaction executor so the
 * producer's aggregate write and its event row can commit or roll back together.
 * Relay methods own their short database transactions.
 */
export class PostgresOutboxRepository {
  private readonly database: Database;

  constructor(database: Database) {
    this.database = database;
  }

  async append(transaction: SqlExecutor, input: OutboxEventInput): Promise<OutboxEvent> {
    if (!transaction || typeof transaction.query !== 'function') {
      throw new ApplicationError('VALIDATION_FAILED', 'An active database transaction is required.');
    }
    const tenantId = requiredText(input.tenantId, 'Tenant ID', 64);
    const outletId = requiredText(input.outletId, 'Outlet ID', 64);
    const aggregateType = requiredText(input.aggregateType, 'Aggregate type', 80);
    const aggregateId = requiredText(input.aggregateId, 'Aggregate ID', 64);
    const aggregateSequence = positiveInteger(input.aggregateSequence, 'Aggregate sequence');
    const eventType = requiredText(input.eventType, 'Event type', 120);
    if (typeof input.payload !== 'object' || input.payload === null || Array.isArray(input.payload)) {
      throw new ApplicationError('VALIDATION_FAILED', 'Event payload must be an object.');
    }
    const createdAt = input.createdAt === undefined ? undefined : validateDate(input.createdAt, 'Event creation time');
    const columns = createdAt
      ? `tenant_id, outlet_id, aggregate_type, aggregate_id, aggregate_sequence, event_type, payload, created_at`
      : `tenant_id, outlet_id, aggregate_type, aggregate_id, aggregate_sequence, event_type, payload`;
    const values = [
      tenantId, outletId, aggregateType, aggregateId, aggregateSequence,
      eventType, JSON.stringify(input.payload),
    ];
    const placeholders = createdAt
      ? '$1, $2, $3, $4, $5, $6, $7::jsonb, $8'
      : '$1, $2, $3, $4, $5, $6, $7::jsonb';
    if (createdAt) values.push(createdAt.toISOString());
    const result = await transaction.query<OutboxRow>(
      `INSERT INTO outbox_events (${columns}) VALUES (${placeholders})
       RETURNING ${RETURNING_COLUMNS}`,
      values,
    );
    const row = result.rows[0];
    if (!row) throw new ApplicationError('INTERNAL', 'Outbox insertion returned no event.');
    return mapEvent(row);
  }

  async claimDue(input: {
    readonly limit: number;
    readonly leaseDurationMs: number;
    readonly now: Date;
    readonly tenantId?: string;
    readonly outletId?: string;
  }): Promise<readonly OutboxEvent[]> {
    const limit = positiveInteger(input.limit, 'Claim limit');
    const leaseDurationMs = positiveInteger(input.leaseDurationMs, 'Lease duration');
    if ((input.tenantId === undefined) !== (input.outletId === undefined)) {
      throw new ApplicationError('VALIDATION_FAILED', 'Tenant and outlet claim scope must be provided together.');
    }
    const tenantId = input.tenantId === undefined ? null : requiredText(input.tenantId, 'Tenant ID', 64);
    const outletId = input.outletId === undefined ? null : requiredText(input.outletId, 'Outlet ID', 64);
    const now = validateDate(input.now, 'Claim time');
    const leaseExpiresAt = new Date(now.getTime() + leaseDurationMs);
    if (!Number.isFinite(leaseExpiresAt.getTime())) {
      throw new ApplicationError('VALIDATION_FAILED', 'Lease expiry is invalid.');
    }
    return this.database.transaction(async (tx) => {
      const result = await tx.query<OutboxRow>(
        `WITH candidates AS (
           SELECT event.event_id
           FROM outbox_events AS event
           WHERE event.status IN ('PENDING', 'PENDING_REDELIVERY')
             AND event.next_attempt_at <= $1
             AND ($4::uuid IS NULL OR event.tenant_id = $4)
             AND ($5::uuid IS NULL OR event.outlet_id = $5)
             AND (event.claim_token IS NULL OR event.claim_expires_at <= $1)
             AND NOT EXISTS (
               SELECT 1
               FROM outbox_events AS earlier
               WHERE earlier.tenant_id = event.tenant_id
                 AND earlier.outlet_id = event.outlet_id
                 AND earlier.aggregate_type = event.aggregate_type
                 AND earlier.aggregate_id = event.aggregate_id
                 AND earlier.aggregate_sequence < event.aggregate_sequence
                 AND earlier.status <> 'DELIVERED'
             )
           ORDER BY event.next_attempt_at ASC, event.created_at ASC, event.event_id ASC
           LIMIT $2
           FOR UPDATE OF event SKIP LOCKED
         )
         UPDATE outbox_events AS claimed
         SET claim_token = gen_random_uuid(),
             claim_expires_at = $3,
             attempt_count = claimed.attempt_count + 1,
             last_attempt_at = $1,
             row_version = claimed.row_version + 1
         FROM candidates
         WHERE claimed.event_id = candidates.event_id
         RETURNING ${RETURNING_COLUMNS.split(/,\s*/).map((column) => 'claimed.' + column).join(', ')}`,
        [now.toISOString(), limit, leaseExpiresAt.toISOString(), tenantId, outletId],
      );
      return Object.freeze(result.rows.map(mapEvent));
    });
  }

  async markDelivered(input: {
    readonly eventId: string;
    readonly claimToken: string;
    readonly deliveredAt: Date;
  }): Promise<boolean> {
    const eventId = requiredText(input.eventId, 'Event ID', 64);
    const claimToken = requiredText(input.claimToken, 'Claim token', 64);
    const deliveredAt = validateDate(input.deliveredAt, 'Delivery time');
    const result = await this.database.query(
      `UPDATE outbox_events
       SET status = 'DELIVERED', delivered_at = $3, next_attempt_at = NULL,
           claim_token = NULL, claim_expires_at = NULL, row_version = row_version + 1
       WHERE event_id = $1 AND claim_token = $2
         AND status IN ('PENDING', 'PENDING_REDELIVERY')
         AND claim_expires_at > $3`,
      [eventId, claimToken, deliveredAt.toISOString()],
    );
    return result.rowCount === 1;
  }

  async recordFailure(input: {
    readonly eventId: string;
    readonly claimToken: string;
    readonly failedAt: Date;
    readonly errorCode: string;
    readonly retryAt: Date | null;
  }): Promise<boolean> {
    const eventId = requiredText(input.eventId, 'Event ID', 64);
    const claimToken = requiredText(input.claimToken, 'Claim token', 64);
    const failedAt = validateDate(input.failedAt, 'Failure time');
    const errorCode = requiredText(input.errorCode, 'Error code', 100);
    const retryAt = input.retryAt === null ? null : validateDate(input.retryAt, 'Retry time');
    if (retryAt && retryAt.getTime() <= failedAt.getTime()) {
      throw new ApplicationError('VALIDATION_FAILED', 'Retry time must be after the failure time.');
    }
    const result = await this.database.query(
      `UPDATE outbox_events
       SET status = CASE WHEN $4::timestamptz IS NULL THEN 'FAILED_DELIVERY' ELSE status END,
           next_attempt_at = $4,
           first_failed_at = COALESCE(first_failed_at, $3),
           last_error_code = $5,
           claim_token = NULL, claim_expires_at = NULL,
           row_version = row_version + 1
       WHERE event_id = $1 AND claim_token = $2
         AND status IN ('PENDING', 'PENDING_REDELIVERY')
         AND claim_expires_at > $3`,
      [eventId, claimToken, failedAt.toISOString(), retryAt?.toISOString() ?? null, errorCode],
    );
    return result.rowCount === 1;
  }

  async requestRedelivery(input: {
    readonly tenantId: string;
    readonly outletId: string;
    readonly eventId: string;
    readonly expectedRowVersion: number;
    readonly requestedAt: Date;
  }): Promise<boolean> {
    const tenantId = requiredText(input.tenantId, 'Tenant ID', 64);
    const outletId = requiredText(input.outletId, 'Outlet ID', 64);
    const eventId = requiredText(input.eventId, 'Event ID', 64);
    const expectedRowVersion = positiveInteger(input.expectedRowVersion, 'Expected row version');
    const requestedAt = validateDate(input.requestedAt, 'Redelivery request time');
    const result = await this.database.query(
      `UPDATE outbox_events
       SET status = 'PENDING_REDELIVERY', next_attempt_at = $5,
           row_version = row_version + 1
       WHERE tenant_id = $1 AND outlet_id = $2 AND event_id = $3
         AND status = 'FAILED_DELIVERY' AND row_version = $4`,
      [tenantId, outletId, eventId, expectedRowVersion, requestedAt.toISOString()],
    );
    return result.rowCount === 1;
  }
}
