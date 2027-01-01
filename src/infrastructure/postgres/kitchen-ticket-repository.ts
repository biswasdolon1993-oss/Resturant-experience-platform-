import { randomUUID } from 'node:crypto';
import type { QueryResultRow } from 'pg';
import type { SqlExecutor } from './database.ts';
import { ApplicationError } from '../../shared-kernel/errors.ts';
import { createOrderSubmittedEvent } from '../../shared-kernel/events/order-submitted.ts';
import { createKitchenTicket, transitionKitchenTicket, type KitchenTicket, type KitchenTicketStatus } from '../../kitchen/kitchen.ts';
import type { StaffContext } from '../../shared-kernel/request-context.ts';
import { createTicketStatusChangedEvent } from '../../shared-kernel/events/ticket-status-changed.ts';

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function requiredUuid(value: unknown, field: string): string {
  if (typeof value !== 'string' || !UUID_PATTERN.test(value)) {
    throw new ApplicationError('VALIDATION_FAILED', field + ' must be a UUID.');
  }
  return value.toLowerCase();
}

export interface PersistSubmittedOrderInput {
  readonly tenantId: string;
  readonly outletId: string;
  readonly orderId: string;
  readonly payload: unknown;
}

/**
 * Persists the kitchen side effects of one OrderSubmitted event.
 *
 * The caller owns the transaction and must invoke this from the consumer
 * handler supplied to PostgresConsumerEventRepository.process(). Ticket rows,
 * ticket items, processed-event bookkeeping and aggregate offsets then commit
 * or roll back together.
 */
export class PostgresKitchenTicketRepository {
  async createFromOrderSubmitted(
    transaction: SqlExecutor,
    input: PersistSubmittedOrderInput,
  ): Promise<readonly KitchenTicket[]> {
    if (!transaction || typeof transaction.query !== 'function') {
      throw new ApplicationError('VALIDATION_FAILED', 'An active database transaction is required.');
    }
    const tenantId = requiredUuid(input?.tenantId, 'Tenant ID');
    const outletId = requiredUuid(input?.outletId, 'Outlet ID');
    const orderId = requiredUuid(input?.orderId, 'Order ID');
    const event = createOrderSubmittedEvent(input?.payload);
    if (event.orderId !== orderId) {
      throw new ApplicationError('VALIDATION_FAILED', 'OrderSubmitted payload order does not match its event aggregate.');
    }

    const grouped = new Map<string, typeof event.lines[number][]>();
    for (const line of event.lines) {
      const stationId = requiredUuid(line.stationId, 'Kitchen station ID');
      requiredUuid(line.lineId, 'Order line ID');
      requiredUuid(line.snapshot.itemId, 'Menu item ID');
      for (const group of line.snapshot.customizations) {
        requiredUuid(group.groupId, 'Customization group ID');
        for (const optionId of group.optionIds) requiredUuid(optionId, 'Customization option ID');
      }
      const stationLines = grouped.get(stationId) ?? [];
      stationLines.push(line);
      grouped.set(stationId, stationLines);
    }

    const tickets: KitchenTicket[] = [];
    for (const [stationId, lines] of grouped) {
      const ticket = createKitchenTicket({
        ticketId: randomUUID(),
        tenantId,
        outletId,
        orderId,
        stationId,
        createdAt: event.submittedAt,
        items: lines.map((line) => ({
          ticketItemId: randomUUID(),
          lineId: line.lineId,
          quantity: line.quantity,
          unitPriceMinorUnits: line.unitPriceMinorUnits,
          lineTotalMinorUnits: line.lineTotalMinorUnits,
          customerInstructions: line.customerInstructions,
          snapshot: line.snapshot,
        })),
      });

      await transaction.query(
        `INSERT INTO kitchen_tickets (
           tenant_id, outlet_id, ticket_id, order_id, station_id, status,
           queued_at, created_at, updated_at
         ) VALUES ($1, $2, $3, $4, $5, 'QUEUED', $6, $6, $6)`,
        [tenantId, outletId, ticket.ticketId, orderId, stationId, event.submittedAt],
      );

      for (const item of ticket.items) {
        await transaction.query(
          `INSERT INTO kitchen_ticket_items (
             tenant_id, outlet_id, ticket_id, order_id, ticket_item_id, line_id,
             quantity, unit_price_minor_units, line_total_minor_units,
             customer_instructions, item_snapshot, created_at
           ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11::jsonb, $12)`,
          [
            tenantId, outletId, ticket.ticketId, orderId, item.ticketItemId, item.lineId,
            item.quantity, item.unitPriceMinorUnits, item.lineTotalMinorUnits,
            item.customerInstructions, JSON.stringify(item.snapshot), event.submittedAt,
          ],
        );
      }
      tickets.push(ticket);
    }

    return Object.freeze(tickets);
  }

  async transitionStatus(
    transaction: SqlExecutor,
    input: {
      readonly context: StaffContext;
      readonly ticketId: string;
      readonly nextStatus: Extract<KitchenTicketStatus, 'IN_PREPARATION' | 'READY'>;
      readonly occurredAt: string;
      readonly authorizeStation: (
        transaction: SqlExecutor,
        context: StaffContext,
        stationId: string,
      ) => Promise<boolean>;
    },
  ): Promise<Pick<KitchenTicket, 'ticketId' | 'status' | 'updatedAt'>> {
    if (!transaction || typeof transaction.query !== 'function'
      || typeof input?.authorizeStation !== 'function') {
      throw new ApplicationError('VALIDATION_FAILED', 'A transaction and station-scope authorizer are required.');
    }
    const context = input.context;
    if (context?.actorType !== 'STAFF'
      || !['kitchen', 'manager', 'owner'].includes(context.role)
      || !context.permissions.includes('ticket:status:update:station')) {
      throw new ApplicationError('FORBIDDEN', 'Permission to update this kitchen ticket is required.');
    }
    const ticketId = requiredUuid(input.ticketId, 'Ticket ID');
    const locked = await transaction.query<{
      ticket_id: string; order_id: string; station_id: string; status: string;
      queued_at: Date | string; started_at: Date | string | null;
      ready_at: Date | string | null; cancelled_at: Date | string | null;
      created_at: Date | string; updated_at: Date | string;
    } & QueryResultRow>(
      `SELECT ticket_id, order_id, station_id, status, queued_at, started_at,
              ready_at, cancelled_at, created_at, updated_at
       FROM kitchen_tickets
       WHERE tenant_id = $1 AND outlet_id = $2 AND ticket_id = $3
       FOR UPDATE`,
      [context.tenantId, context.outletId, ticketId],
    );
    const row = locked.rows[0];
    if (!row) throw new ApplicationError('NOT_FOUND', 'Kitchen ticket not found.');
    if (!await input.authorizeStation(transaction, context, row.station_id)) {
      throw new ApplicationError('FORBIDDEN', 'This kitchen station is outside the staff member\'s assigned scope.');
    }
    const lineResult = await transaction.query<{ line_id: string } & QueryResultRow>(
      `SELECT line_id FROM kitchen_ticket_items
       WHERE tenant_id = $1 AND outlet_id = $2 AND ticket_id = $3
       ORDER BY line_id`,
      [context.tenantId, context.outletId, ticketId],
    );
    const toIso = (value: Date | string): string =>
      value instanceof Date ? value.toISOString() : new Date(value).toISOString();
    const current: KitchenTicket = {
      ticketId: row.ticket_id,
      tenantId: context.tenantId,
      outletId: context.outletId,
      orderId: row.order_id,
      stationId: row.station_id,
      status: row.status as KitchenTicketStatus,
      createdAt: toIso(row.created_at),
      updatedAt: toIso(row.updated_at),
      startedAt: row.started_at === null ? null : toIso(row.started_at),
      readyAt: row.ready_at === null ? null : toIso(row.ready_at),
      cancelledAt: row.cancelled_at === null ? null : toIso(row.cancelled_at),
      items: [],
    };
    const next = transitionKitchenTicket(
      current,
      input.nextStatus,
      context.permissions,
      input.occurredAt,
    );
    const updated = await transaction.query(
      `UPDATE kitchen_tickets
       SET status = $4, started_at = $5, ready_at = $6, updated_at = $7
       WHERE tenant_id = $1 AND outlet_id = $2 AND ticket_id = $3
         AND status = $8`,
      [
        context.tenantId, context.outletId, ticketId, next.status,
        next.startedAt, next.readyAt, next.updatedAt, current.status,
      ],
    );
    if (updated.rowCount !== 1) {
      throw new ApplicationError('CONFLICT_STATE', 'Kitchen ticket changed before the transition could be saved.');
    }
    const event = createTicketStatusChangedEvent({
      schemaVersion: 1,
      ticketId,
      orderId: row.order_id,
      stationId: row.station_id,
      status: next.status,
      occurredAt: input.occurredAt,
      lineIds: lineResult.rows.map((entry) => entry.line_id),
    });
    const sequence = next.status === 'IN_PREPARATION' ? 1 : 2;
    await transaction.query(
      `INSERT INTO outbox_events (
         tenant_id, outlet_id, aggregate_type, aggregate_id, aggregate_sequence,
         event_type, payload, created_at
       ) VALUES ($1, $2, 'KITCHEN_TICKET', $3, $4, 'TicketStatusChanged', $5::jsonb, $6)`,
      [
        context.tenantId, context.outletId, ticketId, sequence,
        JSON.stringify(event), input.occurredAt,
      ],
    );
    return Object.freeze({ ticketId: next.ticketId, status: next.status, updatedAt: next.updatedAt });
  }

}
