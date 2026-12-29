import type { QueryResultRow } from 'pg';
import { randomUUID } from 'node:crypto';
import type { Database, SqlExecutor } from './database.ts';
import type { AssistanceRepository, AssistanceRequest, AssistanceStatus, AssistanceType } from '../../assistance/assistance.ts';
import { ApplicationError } from '../../shared-kernel/errors.ts';

interface Row extends QueryResultRow {
  request_id: string; tenant_id: string; outlet_id: string; service_unit_id: string;
  service_unit_session_id: string; request_type: string; customer_message: string; status: string;
  created_at: Date | string; acknowledged_at: Date | string | null; acknowledged_by_account_id: string | null;
  resolved_at: Date | string | null; resolved_by_account_id: string | null;
}
const COLUMNS = `request_id, tenant_id, outlet_id, service_unit_id, service_unit_session_id,
  request_type, customer_message, status, created_at, acknowledged_at, acknowledged_by_account_id,
  resolved_at, resolved_by_account_id`;
function date(value: Date | string, field: string): Date {
  const result = value instanceof Date ? new Date(value) : new Date(value);
  if (!Number.isFinite(result.getTime())) throw new ApplicationError('INTERNAL', 'Invalid database ' + field + '.');
  return result;
}
function nullableDate(value: Date | string | null, field: string): Date | null {
  return value === null ? null : date(value, field);
}
function map(row: Row): AssistanceRequest {
  if (!['WAITER','WATER','BILL','GENERAL'].includes(row.request_type)
    || !['OPEN','ACKNOWLEDGED','RESOLVED'].includes(row.status)) {
    throw new ApplicationError('INTERNAL', 'Database returned an invalid assistance request state.');
  }
  return Object.freeze({
    requestId: row.request_id, tenantId: row.tenant_id, outletId: row.outlet_id,
    serviceUnitId: row.service_unit_id, serviceUnitSessionId: row.service_unit_session_id,
    requestType: row.request_type as AssistanceType, customerMessage: row.customer_message,
    status: row.status as AssistanceStatus, createdAt: date(row.created_at, 'request time'),
    acknowledgedAt: nullableDate(row.acknowledged_at, 'acknowledgement time'),
    acknowledgedByAccountId: row.acknowledged_by_account_id,
    resolvedAt: nullableDate(row.resolved_at, 'resolution time'),
    resolvedByAccountId: row.resolved_by_account_id,
  });
}
export class PostgresAssistanceRepository implements AssistanceRepository {
  private readonly database: Database;
  constructor(database: Database) { this.database = database; }

  async createOrGetActive(input: {
    requestId: string; tenantId: string; outletId: string; serviceUnitId: string;
    serviceUnitSessionId: string; requestType: AssistanceType; customerMessage: string; createdAt: Date;
  }): Promise<AssistanceRequest> {
    return this.database.transaction(async (tx) => {
      const session = await tx.query(
        `SELECT 1 FROM service_unit_sessions
         WHERE tenant_id=$1 AND outlet_id=$2 AND service_unit_id=$3
           AND service_unit_session_id=$4 AND status='OPEN'
         FOR UPDATE`,
        [input.tenantId,input.outletId,input.serviceUnitId,input.serviceUnitSessionId],
      );
      if (session.rowCount !== 1) {
        throw new ApplicationError('NOT_FOUND', 'The guest table session is no longer active.');
      }
      const inserted = await tx.query<Row>(
        `INSERT INTO assistance_requests (
           tenant_id, outlet_id, request_id, service_unit_id, service_unit_session_id,
           request_type, customer_message, created_at, updated_at
         )
         SELECT $1, $2, $3, $4, $5, $6, $7, $8, $8
         WHERE EXISTS (
           SELECT 1 FROM service_unit_sessions
           WHERE tenant_id = $1 AND outlet_id = $2 AND service_unit_id = $4
             AND service_unit_session_id = $5 AND status = 'OPEN'
         )
         ON CONFLICT (tenant_id, outlet_id, service_unit_session_id, request_type)
           WHERE status IN ('OPEN', 'ACKNOWLEDGED')
         DO NOTHING
         RETURNING ${COLUMNS}`,
        [input.tenantId,input.outletId,input.requestId,input.serviceUnitId,input.serviceUnitSessionId,
          input.requestType,input.customerMessage,input.createdAt.toISOString()],
      );
      if (inserted.rows[0]) {
        const request = map(inserted.rows[0]);
        // The request and its deterministic waiter task are one atomic workflow.
        const taskId = randomUUID();
        await tx.query(
          `INSERT INTO waiter_tasks (
             tenant_id, outlet_id, task_id, service_unit_id, service_unit_session_id,
             source_type, source_id, task_type, created_at, updated_at
           ) VALUES ($1,$2,$3,$4,$5,'ASSISTANCE_REQUEST',$6,$7,$8,$8)`,
          [request.tenantId,request.outletId,taskId,request.serviceUnitId,
            request.serviceUnitSessionId,request.requestId,
            request.requestType === 'BILL' ? 'BILL' : 'ASSISTANCE',request.createdAt.toISOString()],
        );
        await tx.query(
          `INSERT INTO assistance_request_events
           (tenant_id,outlet_id,request_id,actor_type,event_type,previous_status,next_status,occurred_at)
           VALUES ($1,$2,$3,'GUEST','CREATED',NULL,'OPEN',$4)`,
          [request.tenantId,request.outletId,request.requestId,request.createdAt.toISOString()],
        );
        await tx.query(
          `INSERT INTO waiter_task_events
           (tenant_id,outlet_id,task_id,actor_type,event_type,previous_status,next_status,occurred_at)
           VALUES ($1,$2,$3,'SYSTEM','CREATED',NULL,'OPEN',$4)`,
          [request.tenantId,request.outletId,taskId,request.createdAt.toISOString()],
        );
        return request;
      }
      const existing = await tx.query<Row>(
        `SELECT ${COLUMNS} FROM assistance_requests
         WHERE tenant_id = $1 AND outlet_id = $2 AND service_unit_session_id = $3
           AND request_type = $4 AND status IN ('OPEN','ACKNOWLEDGED')
         ORDER BY created_at DESC LIMIT 1`,
        [input.tenantId,input.outletId,input.serviceUnitSessionId,input.requestType],
      );
      if (existing.rows[0]) return map(existing.rows[0]);
      throw new ApplicationError('NOT_FOUND', 'The guest table session is no longer active.');
    });
  }

  async findGuestRequest(input: {
    tenantId: string; outletId: string; serviceUnitId: string; serviceUnitSessionId: string; requestId: string;
  }): Promise<AssistanceRequest | null> {
    const result = await this.database.query<Row>(
      `SELECT ${COLUMNS} FROM assistance_requests
       WHERE tenant_id=$1 AND outlet_id=$2 AND service_unit_id=$3
         AND service_unit_session_id=$4 AND request_id=$5`,
      [input.tenantId,input.outletId,input.serviceUnitId,input.serviceUnitSessionId,input.requestId],
    );
    return result.rows[0] ? map(result.rows[0]) : null;
  }

  async findStaffRequest(input: { tenantId: string; outletId: string; requestId: string }): Promise<AssistanceRequest | null> {
    const result = await this.database.query<Row>(
      `SELECT ${COLUMNS} FROM assistance_requests
       WHERE tenant_id=$1 AND outlet_id=$2 AND request_id=$3`,
      [input.tenantId,input.outletId,input.requestId],
    );
    return result.rows[0] ? map(result.rows[0]) : null;
  }

  async listOpen(input: {
    tenantId: string; outletId: string; serviceUnitIds: readonly string[];
  }): Promise<readonly AssistanceRequest[]> {
    const result = await this.database.query<Row>(
      `SELECT ${COLUMNS} FROM assistance_requests
       WHERE tenant_id=$1 AND outlet_id=$2 AND service_unit_id=ANY($3::uuid[])
         AND status IN ('OPEN','ACKNOWLEDGED')
       ORDER BY created_at ASC,request_id ASC`,
      [input.tenantId,input.outletId,[...input.serviceUnitIds]],
    );
    return Object.freeze(result.rows.map(map));
  }

  async transition(input: {
    tenantId: string; outletId: string; requestId: string;
    expectedStatus: 'OPEN' | 'ACKNOWLEDGED'; nextStatus: 'ACKNOWLEDGED' | 'RESOLVED';
    actorAccountId: string; occurredAt: Date;
  }): Promise<AssistanceRequest | null> {
    return this.database.transaction(async (tx) => {
      const columns = input.nextStatus === 'ACKNOWLEDGED'
        ? `status='ACKNOWLEDGED', acknowledged_at=$6, acknowledged_by_account_id=$5, updated_at=$6`
        : `status='RESOLVED', resolved_at=$6, resolved_by_account_id=$5, updated_at=$6`;
      const result = await tx.query<Row>(
        `UPDATE assistance_requests SET ${columns}
         WHERE tenant_id=$1 AND outlet_id=$2 AND request_id=$3 AND status=$4
         RETURNING ${COLUMNS}`,
        [input.tenantId,input.outletId,input.requestId,input.expectedStatus,input.actorAccountId,input.occurredAt.toISOString()],
      );
      if (!result.rows[0]) return null;
      await tx.query(
        `INSERT INTO assistance_request_events
         (tenant_id,outlet_id,request_id,actor_type,actor_account_id,event_type,previous_status,next_status,occurred_at)
         VALUES ($1,$2,$3,'STAFF',$4,$5,$6,$7,$8)`,
        [input.tenantId,input.outletId,input.requestId,input.actorAccountId,
          input.nextStatus,input.expectedStatus,input.nextStatus,input.occurredAt.toISOString()],
      );
      if (input.nextStatus === 'RESOLVED') {
        const cancelled = await tx.query<{task_id:string;previous_status:string}>(
          `WITH candidates AS (
             SELECT task_id,status AS previous_status FROM waiter_tasks
             WHERE tenant_id=$1 AND outlet_id=$2 AND source_type='ASSISTANCE_REQUEST'
               AND source_id=$3 AND status IN ('OPEN','CONFIRMED')
             FOR UPDATE
           ), changed AS (
             UPDATE waiter_tasks AS task
             SET status='CANCELLED',cancelled_at=$4,cancelled_by_account_id=$5,updated_at=$4
             FROM candidates
             WHERE task.tenant_id=$1 AND task.outlet_id=$2 AND task.task_id=candidates.task_id
             RETURNING task.task_id,candidates.previous_status
           )
           SELECT task_id,previous_status FROM changed`,
          [input.tenantId,input.outletId,input.requestId,input.occurredAt.toISOString(),input.actorAccountId],
        );
        for (const task of cancelled.rows) {
          await tx.query(
            `INSERT INTO waiter_task_events
             (tenant_id,outlet_id,task_id,actor_type,actor_account_id,event_type,previous_status,next_status,occurred_at)
             VALUES ($1,$2,$3,'STAFF',$4,'CANCELLED',$5,'CANCELLED',$6)`,
            [input.tenantId,input.outletId,task.task_id,input.actorAccountId,task.previous_status,input.occurredAt.toISOString()],
          );
        }
      }
      return map(result.rows[0]);
    });
  }
}
