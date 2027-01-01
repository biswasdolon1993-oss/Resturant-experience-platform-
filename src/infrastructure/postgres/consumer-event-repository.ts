import type { QueryResultRow } from 'pg';
import type { Database, SqlExecutor } from './database.ts';
import { ApplicationError } from '../../shared-kernel/errors.ts';

export interface ConsumerEvent {
  readonly eventId: string;
  readonly tenantId: string;
  readonly outletId: string;
  readonly aggregateType: string;
  readonly aggregateId: string;
  readonly aggregateSequence: number;
}

export type ConsumerProcessResult =
  | { readonly status: 'PROCESSED'; readonly sequence: number }
  | { readonly status: 'DUPLICATE'; readonly sequence: number }
  | { readonly status: 'SEQUENCE_MISMATCH'; readonly expectedSequence: number; readonly receivedSequence: number };

export type ConsumerHandler = (transaction: SqlExecutor) => Promise<void>;

interface OffsetRow extends QueryResultRow {
  last_processed_sequence: string | number;
}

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

function databaseSequence(value: unknown): number {
  const parsed = typeof value === 'number' ? value
    : typeof value === 'string' && /^\d+$/.test(value) ? Number(value) : NaN;
  if (!Number.isSafeInteger(parsed) || parsed < 0) {
    throw new ApplicationError('INTERNAL', 'Database returned an invalid consumer sequence offset.');
  }
  return parsed;
}

/**
 * Executes one consumer's side effects and its idempotency/sequence bookkeeping
 * in a single PostgreSQL transaction. A handler must use only the supplied
 * transaction executor for every database write it performs.
 */
export class PostgresConsumerEventRepository {
  private readonly database: Database;

  constructor(database: Database) {
    this.database = database;
  }

  async process(input: {
    readonly consumerName: string;
    readonly event: ConsumerEvent;
    readonly handle: ConsumerHandler;
  }): Promise<ConsumerProcessResult> {
    const consumerName = requiredText(input.consumerName, 'Consumer name', 100);
    const event = input.event;
    if (!event || typeof event !== 'object') {
      throw new ApplicationError('VALIDATION_FAILED', 'Consumer event is required.');
    }
    const eventId = requiredText(event.eventId, 'Event ID', 64);
    const tenantId = requiredText(event.tenantId, 'Tenant ID', 64);
    const outletId = requiredText(event.outletId, 'Outlet ID', 64);
    const aggregateType = requiredText(event.aggregateType, 'Aggregate type', 80);
    const aggregateId = requiredText(event.aggregateId, 'Aggregate ID', 64);
    const aggregateSequence = positiveInteger(event.aggregateSequence, 'Aggregate sequence');
    if (typeof input.handle !== 'function') {
      throw new ApplicationError('VALIDATION_FAILED', 'Consumer handler is required.');
    }

    return this.database.transaction(async (transaction) => {
      await transaction.query(
        `INSERT INTO consumer_aggregate_offsets (
           tenant_id, outlet_id, consumer_name, aggregate_type, aggregate_id,
           last_processed_sequence
         ) VALUES ($1, $2, $3, $4, $5, 0)
         ON CONFLICT (
           tenant_id, outlet_id, consumer_name, aggregate_type, aggregate_id
         ) DO NOTHING`,
        [tenantId, outletId, consumerName, aggregateType, aggregateId],
      );

      const offsetResult = await transaction.query<OffsetRow>(
        `SELECT last_processed_sequence::text
         FROM consumer_aggregate_offsets
         WHERE tenant_id = $1 AND outlet_id = $2 AND consumer_name = $3
           AND aggregate_type = $4 AND aggregate_id = $5
         FOR UPDATE`,
        [tenantId, outletId, consumerName, aggregateType, aggregateId],
      );
      const offsetRow = offsetResult.rows[0];
      if (!offsetRow) {
        throw new ApplicationError('INTERNAL', 'Consumer sequence offset could not be locked.');
      }
      const lastProcessedSequence = databaseSequence(offsetRow.last_processed_sequence);

      const duplicateResult = await transaction.query(
        `SELECT 1
         FROM consumer_processed_events
         WHERE consumer_name = $1 AND event_id = $2
         LIMIT 1`,
        [consumerName, eventId],
      );
      if ((duplicateResult.rowCount ?? duplicateResult.rows.length) > 0) {
        return Object.freeze({ status: 'DUPLICATE', sequence: aggregateSequence });
      }

      const expectedSequence = lastProcessedSequence + 1;
      if (!Number.isSafeInteger(expectedSequence) || aggregateSequence !== expectedSequence) {
        return Object.freeze({
          status: 'SEQUENCE_MISMATCH',
          expectedSequence,
          receivedSequence: aggregateSequence,
        });
      }

      await input.handle(transaction);

      await transaction.query(
        `INSERT INTO consumer_processed_events (
           consumer_name, event_id, tenant_id, outlet_id,
           aggregate_type, aggregate_id, aggregate_sequence
         ) VALUES ($1, $2, $3, $4, $5, $6, $7)`,
        [consumerName, eventId, tenantId, outletId, aggregateType, aggregateId, aggregateSequence],
      );

      const updated = await transaction.query(
        `UPDATE consumer_aggregate_offsets
         SET last_processed_sequence = $6, updated_at = clock_timestamp()
         WHERE tenant_id = $1 AND outlet_id = $2 AND consumer_name = $3
           AND aggregate_type = $4 AND aggregate_id = $5
           AND last_processed_sequence = $7`,
        [
          tenantId, outletId, consumerName, aggregateType, aggregateId,
          aggregateSequence, lastProcessedSequence,
        ],
      );
      if (updated.rowCount !== 1) {
        throw new ApplicationError('CONFLICT_STATE', 'Consumer sequence offset changed unexpectedly.');
      }

      return Object.freeze({ status: 'PROCESSED', sequence: aggregateSequence });
    });
  }
}
