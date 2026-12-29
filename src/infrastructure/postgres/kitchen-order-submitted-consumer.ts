import { ApplicationError } from '../../shared-kernel/errors.ts';
import type { ConsumerProcessResult } from './consumer-event-repository.ts';
import { PostgresConsumerEventRepository } from './consumer-event-repository.ts';
import type { OutboxEvent } from './outbox-repository.ts';
import { PostgresKitchenTicketRepository } from './kitchen-ticket-repository.ts';

const CONSUMER_NAME = 'kitchen';
const ORDER_AGGREGATE_TYPE = 'ORDER';
const ORDER_SUBMITTED_EVENT_TYPE = 'OrderSubmitted';

/**
 * Dispatches OrderSubmitted outbox envelopes into the kitchen projection.
 *
 * Kitchen ticket writes run inside the consumer repository's transaction,
 * alongside processed-event and aggregate-offset bookkeeping.
 */
export class KitchenOrderSubmittedConsumer {
  private readonly consumerEvents: PostgresConsumerEventRepository;
  private readonly kitchenTickets: PostgresKitchenTicketRepository;

  constructor(
    consumerEvents: PostgresConsumerEventRepository,
    kitchenTickets: PostgresKitchenTicketRepository,
  ) {
    this.consumerEvents = consumerEvents;
    this.kitchenTickets = kitchenTickets;
  }

  async process(event: OutboxEvent): Promise<ConsumerProcessResult> {
    if (!event || event.aggregateType !== ORDER_AGGREGATE_TYPE
      || event.eventType !== ORDER_SUBMITTED_EVENT_TYPE) {
      throw new ApplicationError(
        'VALIDATION_FAILED',
        'Kitchen consumer only accepts ORDER OrderSubmitted events.',
      );
    }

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
        await this.kitchenTickets.createFromOrderSubmitted(transaction, {
          tenantId: event.tenantId,
          outletId: event.outletId,
          orderId: event.aggregateId,
          payload: event.payload,
        });
      },
    });
  }
}
