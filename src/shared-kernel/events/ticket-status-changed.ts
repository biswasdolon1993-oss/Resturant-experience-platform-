import { ApplicationError } from '../errors.ts';

export const TICKET_STATUS_CHANGED_STATUSES = Object.freeze([
  'IN_PREPARATION',
  'READY',
] as const);

export type TicketStatusChangedStatus = (typeof TICKET_STATUS_CHANGED_STATUSES)[number];

export interface TicketStatusChangedEvent {
  readonly schemaVersion: 1;
  readonly ticketId: string;
  readonly orderId: string;
  readonly stationId: string;
  readonly status: TicketStatusChangedStatus;
  readonly occurredAt: string;
  readonly lineIds: readonly string[];
}

function requiredUuid(value: unknown, field: string): string {
  if (typeof value !== 'string'
    || !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(value)) {
    throw new ApplicationError('VALIDATION_FAILED', field + ' must be a UUID.');
  }
  return value.toLowerCase();
}

function timestamp(value: unknown): string {
  if (typeof value !== 'string'
    || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/.test(value)) {
    throw new ApplicationError('VALIDATION_FAILED', 'Ticket transition timestamp must be a UTC ISO timestamp.');
  }
  const parsed = new Date(value);
  if (!Number.isFinite(parsed.getTime()) || parsed.toISOString() !== value) {
    throw new ApplicationError('VALIDATION_FAILED', 'Ticket transition timestamp is invalid.');
  }
  return value;
}

/** Validates and freezes the immutable payload for one kitchen ticket transition. */
export function createTicketStatusChangedEvent(input: unknown): TicketStatusChangedEvent {
  if (typeof input !== 'object' || input === null || Array.isArray(input)) {
    throw new ApplicationError('VALIDATION_FAILED', 'TicketStatusChanged input must be an object.');
  }
  const raw = input as Record<string, unknown>;
  if (raw.schemaVersion !== 1 || !TICKET_STATUS_CHANGED_STATUSES.includes(raw.status as TicketStatusChangedStatus)
    || !Array.isArray(raw.lineIds) || raw.lineIds.length < 1 || raw.lineIds.length > 500
    || !raw.lineIds.every((id) => typeof id === 'string' && id.trim().length > 0)) {
    throw new ApplicationError('VALIDATION_FAILED', 'TicketStatusChanged version, status or line IDs are invalid.');
  }
  const lineIds = raw.lineIds.map((id) => requiredUuid(id, 'Order line ID'));
  if (new Set(lineIds).size !== lineIds.length) {
    throw new ApplicationError('VALIDATION_FAILED', 'TicketStatusChanged line IDs must be unique.');
  }
  return Object.freeze({
    schemaVersion: 1,
    ticketId: requiredUuid(raw.ticketId, 'Ticket ID'),
    orderId: requiredUuid(raw.orderId, 'Order ID'),
    stationId: requiredUuid(raw.stationId, 'Kitchen station ID'),
    status: raw.status as TicketStatusChangedStatus,
    occurredAt: timestamp(raw.occurredAt),
    lineIds: Object.freeze(lineIds),
  });
}
