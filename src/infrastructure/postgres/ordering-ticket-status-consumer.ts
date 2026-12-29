import { ApplicationError } from '../../shared-kernel/errors.ts';
import { createTicketStatusChangedEvent } from '../../shared-kernel/events/ticket-status-changed.ts';
import type { ConsumerProcessResult } from './consumer-event-repository.ts';
import { PostgresConsumerEventRepository } from './consumer-event-repository.ts';
import type { OutboxEvent } from './outbox-repository.ts';

const CONSUMER_NAME = 'ordering';
const AGGREGATE_TYPE = 'KITCHEN_TICKET';
const EVENT_TYPE = 'TicketStatusChanged';

/**
 * Applies kitchen ticket progress to its source order lines.
 * Line updates and consumer sequence bookkeeping share one transaction.
 */
export class OrderingTicketStatusConsumer {
  private readonly consumerEvents: PostgresConsumerEventRepository;

  constructor(consumerEvents: PostgresConsumerEventRepository) {
    this.consumerEvents = consumerEvents;
  }

  async process(event: OutboxEvent): Promise<ConsumerProcessResult> {
    if (!event || event.aggregateType !== AGGREGATE_TYPE || event.eventType !== EVENT_TYPE) {
      throw new ApplicationError(
        'VALIDATION_FAILED',
        'Ordering consumer only accepts KITCHEN_TICKET TicketStatusChanged events.',
      );
    }
    const payload = createTicketStatusChangedEvent(event.payload);
    if (payload.ticketId !== event.aggregateId) {
      throw new ApplicationError('VALIDATION_FAILED', 'Ticket status payload does not match its aggregate.');
    }
    const expectedSequence = payload.status === 'IN_PREPARATION' ? 1 : 2;
    if (event.aggregateSequence !== expectedSequence) {
      throw new ApplicationError('VALIDATION_FAILED', 'Ticket status does not match its aggregate sequence.');
    }
    const previousStatus = payload.status === 'IN_PREPARATION' ? 'SUBMITTED' : 'IN_PREPARATION';

    return this.consumerEvents.process({
      consumerName: CONSUMER_NAME,
      event: {
        eventId: event.eventId,
        tenantId: event.tenantId,
        outletId: event.outletId,
        aggregateType: event.aggregateType,
        aggregateId: event.aggregateId,
        aggregateSequence: event.aggregateSequence,
      },
      handle: async (transaction) => {
        const updated = await transaction.query(
          `UPDATE order_lines
           SET status = $6
           WHERE tenant_id = $1 AND outlet_id = $2 AND order_id = $3
             AND line_id = ANY($4::uuid[]) AND status = $5
           RETURNING line_id`,
          [
            event.tenantId,
            event.outletId,
            payload.orderId,
            payload.lineIds,
            previousStatus,
            payload.status,
          ],
        );
        if (updated.rowCount !== payload.lineIds.length) {
          throw new ApplicationError(
            'CONFLICT_STATE',
            'Kitchen ticket status does not match every linked order line.',
          );
        }
        const parent = await transaction.query(
          `UPDATE customer_orders
           SET version = version + 1, updated_at = GREATEST(updated_at, $4::timestamptz)
           WHERE tenant_id = $1 AND outlet_id = $2 AND order_id = $3
             AND status = 'SUBMITTED'
           RETURNING order_id`,
          [event.tenantId, event.outletId, payload.orderId, payload.occurredAt],
        );
        if (parent.rowCount !== 1) {
          throw new ApplicationError('CONFLICT_STATE', 'The source order is not in a submitted state.');
        }
      },
    });
  }
}
