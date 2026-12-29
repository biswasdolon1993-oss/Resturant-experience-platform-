import { randomUUID } from 'node:crypto';
import type { SqlExecutor } from './database.ts';
import { ApplicationError } from '../../shared-kernel/errors.ts';
import { createOrderSubmittedEvent } from '../../shared-kernel/events/order-submitted.ts';
import { createKitchenTicket, type KitchenTicket } from '../../kitchen/kitchen.ts';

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
}
