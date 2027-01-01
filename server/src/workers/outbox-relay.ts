import { ApplicationError } from '../../../src/shared-kernel/errors.ts';
import { KitchenOrderSubmittedConsumer } from '../../../src/infrastructure/postgres/kitchen-order-submitted-consumer.ts';
import type { ConsumerProcessResult } from '../../../src/infrastructure/postgres/consumer-event-repository.ts';
import { OrderingTicketStatusConsumer } from '../../../src/infrastructure/postgres/ordering-ticket-status-consumer.ts';
import { PostgresOutboxRepository, type OutboxEvent } from '../../../src/infrastructure/postgres/outbox-repository.ts';

const BATCH_SIZE = 10;
const LEASE_DURATION_MS = 30_000;
const POLL_INTERVAL_MS = 1_000;
const MAX_ATTEMPTS = 5;

class UnsupportedOutboxEventError extends Error {}

export interface OutboxRelayRunResult {
  readonly claimed: number;
  readonly delivered: number;
  readonly failed: number;
  readonly leaseLost: number;
}

/** Runs the durable outbox in the API process. Claims are leased in PostgreSQL,
 * and consumer effects remain transactionally idempotent across retries. */
export class OutboxRelay {
  private readonly outbox: PostgresOutboxRepository;
  private readonly kitchen: KitchenOrderSubmittedConsumer;
  private readonly ordering: OrderingTicketStatusConsumer;
  private readonly scope?: { readonly tenantId: string; readonly outletId: string };
  private stopping = false;
  private loopPromise: Promise<void> | undefined;

  constructor(input: {
    outbox: PostgresOutboxRepository;
    kitchen: KitchenOrderSubmittedConsumer;
    ordering: OrderingTicketStatusConsumer;
    scope?: { readonly tenantId: string; readonly outletId: string };
  }) {
    this.outbox = input.outbox;
    this.kitchen = input.kitchen;
    this.ordering = input.ordering;
    this.scope = input.scope;
  }

  start(): void {
    if (this.loopPromise) return;
    this.stopping = false;
    this.loopPromise = this.runLoop();
  }

  async stop(): Promise<void> {
    this.stopping = true;
    await this.loopPromise;
    this.loopPromise = undefined;
  }

  async runOnce(now = new Date()): Promise<OutboxRelayRunResult> {
    const events = await this.outbox.claimDue({
      limit: BATCH_SIZE,
      leaseDurationMs: LEASE_DURATION_MS,
      now,
      ...(this.scope ?? {}),
    });
    let delivered = 0;
    let failed = 0;
    let leaseLost = 0;

    for (const event of events) {
      if (!event.claimToken) {
        failed += 1;
        continue;
      }
      try {
        await this.dispatch(event);
        const completed = await this.outbox.markDelivered({
          eventId: event.eventId,
          claimToken: event.claimToken,
          // Keep delivery time at or after the database claim timestamp. This
          // matters when clocks differ or a caller supplies a deterministic
          // future claim time; the outbox timestamp constraint remains intact.
          deliveredAt: new Date(Math.max(
            Date.now(),
            event.createdAt.getTime(),
            event.lastAttemptAt?.getTime() ?? 0,
          )),
        });
        if (completed) delivered += 1;
        else leaseLost += 1;
      } catch (error) {
        const terminal = error instanceof UnsupportedOutboxEventError;
        const retryAt = terminal || event.attemptCount >= MAX_ATTEMPTS
          ? null
          : new Date(Date.now() + Math.min(60_000, 1_000 * (2 ** (event.attemptCount - 1))));
        let recorded: boolean;
        try {
          recorded = await this.outbox.recordFailure({
            eventId: event.eventId,
            claimToken: event.claimToken,
            failedAt: new Date(),
            errorCode: terminal ? 'UNSUPPORTED_EVENT_TYPE' : 'CONSUMER_PROCESSING_FAILED',
            retryAt,
          });
        } catch (persistenceError) {
          // Preserve both failures. In particular, a PostgreSQL transaction-aborted
          // error here must not hide the consumer/acknowledgement error that caused it.
          throw new AggregateError(
            [error, persistenceError],
            'Outbox event processing failed and the failure could not be recorded.',
          );
        }
        if (recorded) failed += 1;
        else leaseLost += 1;
      }
    }

    return Object.freeze({ claimed: events.length, delivered, failed, leaseLost });
  }

  private async dispatch(event: OutboxEvent): Promise<void> {
    let result: ConsumerProcessResult;
    if (event.aggregateType === 'ORDER' && event.eventType === 'OrderSubmitted') {
      result = await this.kitchen.process(event);
    } else if (event.aggregateType === 'KITCHEN_TICKET' && event.eventType === 'TicketStatusChanged') {
      result = await this.ordering.process(event);
    } else {
      throw new UnsupportedOutboxEventError('No outbox consumer is registered for this event.');
    }
    if (result.status === 'SEQUENCE_MISMATCH') {
      throw new ApplicationError('CONFLICT_STATE', 'Consumer aggregate sequence is not ready.');
    }
  }

  private async runLoop(): Promise<void> {
    while (!this.stopping) {
      try {
        const result = await this.runOnce();
        if (result.claimed === 0 && !this.stopping) {
          await new Promise<void>((resolve) => setTimeout(resolve, POLL_INTERVAL_MS));
        }
      } catch {
        if (!this.stopping) {
          await new Promise<void>((resolve) => setTimeout(resolve, POLL_INTERVAL_MS));
        }
      }
    }
  }
}
