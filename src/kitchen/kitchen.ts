import { ApplicationError } from '../shared-kernel/errors.ts';
import type { Permission } from '../shared-kernel/permissions.ts';
import type { OrderSubmittedItemSnapshot } from '../shared-kernel/events/order-submitted.ts';

export const KITCHEN_TICKET_STATUSES = Object.freeze([
  'QUEUED',
  'IN_PREPARATION',
  'READY',
  'CANCELLED',
] as const);

export type KitchenTicketStatus = (typeof KITCHEN_TICKET_STATUSES)[number];

export interface KitchenTicketItem {
  readonly ticketItemId: string;
  readonly lineId: string;
  readonly quantity: number;
  readonly unitPriceMinorUnits: number;
  readonly lineTotalMinorUnits: number;
  readonly customerInstructions: string;
  readonly snapshot: OrderSubmittedItemSnapshot;
}

export interface KitchenTicket {
  readonly ticketId: string;
  readonly tenantId: string;
  readonly outletId: string;
  readonly orderId: string;
  readonly stationId: string;
  readonly status: KitchenTicketStatus;
  readonly createdAt: string;
  readonly updatedAt: string;
  readonly startedAt: string | null;
  readonly readyAt: string | null;
  readonly cancelledAt: string | null;
  readonly items: readonly KitchenTicketItem[];
}

export interface CreateKitchenTicketInput {
  readonly ticketId: string;
  readonly tenantId: string;
  readonly outletId: string;
  readonly orderId: string;
  readonly stationId: string;
  readonly createdAt: string;
  readonly items: readonly KitchenTicketItem[];
}

function requiredText(value: unknown, field: string, maximum = 120): string {
  if (typeof value !== 'string' || value.trim().length === 0 || value.length > maximum) {
    throw new ApplicationError('VALIDATION_FAILED', field + ' is invalid.');
  }
  return value.trim();
}

function signedInteger(value: unknown, field: string): number {
  if (!Number.isSafeInteger(value)) {
    throw new ApplicationError('VALIDATION_FAILED', field + ' must be a safe integer.');
  }
  return value as number;
}

function timestamp(value: unknown, field: string): string {
  if (typeof value !== 'string'
    || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/.test(value)) {
    throw new ApplicationError('VALIDATION_FAILED', field + ' must be a UTC ISO timestamp.');
  }
  const parsed = new Date(value);
  if (!Number.isFinite(parsed.getTime()) || parsed.toISOString() !== value) {
    throw new ApplicationError('VALIDATION_FAILED', field + ' is invalid.');
  }
  return value;
}

function snapshotCopy(value: OrderSubmittedItemSnapshot): OrderSubmittedItemSnapshot {
  if (typeof value !== 'object' || value === null || !Array.isArray(value.customizations)
    || value.customizations.length > 30) {
    throw new ApplicationError('VALIDATION_FAILED', 'Kitchen item snapshot is invalid.');
  }
  const customizations = value.customizations.map((group) => {
    if (typeof group !== 'object' || group === null
      || !Array.isArray(group.optionIds) || !Array.isArray(group.optionNames)
      || group.optionIds.length !== group.optionNames.length) {
      throw new ApplicationError('VALIDATION_FAILED', 'Kitchen customization snapshot is invalid.');
    }
    return Object.freeze({
      groupId: requiredText(group.groupId, 'Customization group ID'),
      groupName: requiredText(group.groupName, 'Customization group name'),
      optionIds: Object.freeze(group.optionIds.map((id: string) => requiredText(id, 'Customization option ID'))),
      optionNames: Object.freeze(group.optionNames.map((name: string) => requiredText(name, 'Customization option name'))),
      priceDeltaMinorUnits: signedInteger(group.priceDeltaMinorUnits, 'Customization price adjustment'),
    });
  });
  if (!Number.isSafeInteger(value.basePriceMinorUnits) || value.basePriceMinorUnits < 0) {
    throw new ApplicationError('VALIDATION_FAILED', 'Kitchen item base price is invalid.');
  }
  return Object.freeze({
    itemId: requiredText(value.itemId, 'Item ID'),
    itemName: requiredText(value.itemName, 'Item name'),
    itemDescription: typeof value.itemDescription === 'string' && value.itemDescription.length <= 2000
      ? value.itemDescription.trim()
      : (() => { throw new ApplicationError('VALIDATION_FAILED', 'Item description is invalid.'); })(),
    basePriceMinorUnits: value.basePriceMinorUnits,
    customizations: Object.freeze(customizations),
  });
}

function copyItem(item: KitchenTicketItem): KitchenTicketItem {
  if (typeof item !== 'object' || item === null) {
    throw new ApplicationError('VALIDATION_FAILED', 'Kitchen ticket item is invalid.');
  }
  if (!Number.isSafeInteger(item.quantity) || item.quantity < 1 || item.quantity > 99
    || !Number.isSafeInteger(item.unitPriceMinorUnits) || item.unitPriceMinorUnits < 0
    || !Number.isSafeInteger(item.lineTotalMinorUnits) || item.lineTotalMinorUnits < 0
    || item.unitPriceMinorUnits * item.quantity !== item.lineTotalMinorUnits
    || !Number.isSafeInteger(item.unitPriceMinorUnits * item.quantity)
    || typeof item.customerInstructions !== 'string' || item.customerInstructions.length > 1000) {
    throw new ApplicationError('VALIDATION_FAILED', 'Kitchen ticket item values are invalid.');
  }
  const snapshot = snapshotCopy(item.snapshot);
  const customizationAdjustment = snapshot.customizations.reduce(
    (sum, group) => sum + group.priceDeltaMinorUnits, 0);
  if (!Number.isSafeInteger(customizationAdjustment)
    || snapshot.basePriceMinorUnits + customizationAdjustment !== item.unitPriceMinorUnits) {
    throw new ApplicationError('VALIDATION_FAILED', 'Kitchen item price does not match its immutable snapshot.');
  }
  return Object.freeze({
    ticketItemId: requiredText(item.ticketItemId, 'Ticket item ID', 64),
    lineId: requiredText(item.lineId, 'Order line ID', 64),
    quantity: item.quantity,
    unitPriceMinorUnits: item.unitPriceMinorUnits,
    lineTotalMinorUnits: item.lineTotalMinorUnits,
    customerInstructions: item.customerInstructions.trim(),
    snapshot,
  });
}

/** Creates a queued ticket from immutable submitted-order snapshots. */
export function createKitchenTicket(input: CreateKitchenTicketInput): KitchenTicket {
  if (typeof input !== 'object' || input === null || !Array.isArray(input.items)
    || input.items.length < 1 || input.items.length > 500) {
    throw new ApplicationError('VALIDATION_FAILED', 'Kitchen ticket input or items are invalid.');
  }
  const items = input.items.map(copyItem);
  if (new Set(items.map((item) => item.ticketItemId)).size !== items.length
    || new Set(items.map((item) => item.lineId)).size !== items.length) {
    throw new ApplicationError('VALIDATION_FAILED', 'Kitchen ticket item and order line IDs must be unique.');
  }
  const createdAt = timestamp(input.createdAt, 'Ticket creation time');
  return Object.freeze({
    ticketId: requiredText(input.ticketId, 'Ticket ID', 64),
    tenantId: requiredText(input.tenantId, 'Tenant ID', 64),
    outletId: requiredText(input.outletId, 'Outlet ID', 64),
    orderId: requiredText(input.orderId, 'Order ID', 64),
    stationId: requiredText(input.stationId, 'Station ID', 64),
    status: 'QUEUED',
    createdAt,
    updatedAt: createdAt,
    startedAt: null,
    readyAt: null,
    cancelledAt: null,
    items: Object.freeze(items),
  });
}

/**
 * Applies one legal state transition. The caller must already have established
 * actor identity, tenant/outlet scope, ticket ownership and station assignment.
 */
export function transitionKitchenTicket(
  ticket: KitchenTicket,
  nextStatus: KitchenTicketStatus,
  permissions: readonly Permission[],
  occurredAt: string,
): KitchenTicket {
  const at = timestamp(occurredAt, 'Transition time');
  if (!KITCHEN_TICKET_STATUSES.includes(nextStatus)) {
    throw new ApplicationError('VALIDATION_FAILED', 'Kitchen ticket status is invalid.');
  }
  if (Date.parse(at) < Date.parse(ticket.updatedAt)) {
    throw new ApplicationError('VALIDATION_FAILED', 'Kitchen ticket transition time cannot move backwards.');
  }

  if (nextStatus === 'IN_PREPARATION' && ticket.status === 'QUEUED') {
    if (!permissions.includes('ticket:status:update:station')) {
      throw new ApplicationError('FORBIDDEN', 'Permission to update kitchen ticket status is required.');
    }
    return Object.freeze({ ...ticket, status: nextStatus, startedAt: at, updatedAt: at });
  }

  if (nextStatus === 'READY' && ticket.status === 'IN_PREPARATION') {
    if (!permissions.includes('ticket:status:update:station')) {
      throw new ApplicationError('FORBIDDEN', 'Permission to update kitchen ticket status is required.');
    }
    return Object.freeze({ ...ticket, status: nextStatus, readyAt: at, updatedAt: at });
  }

  if (nextStatus === 'CANCELLED'
    && (ticket.status === 'QUEUED' || ticket.status === 'IN_PREPARATION')) {
    if (!permissions.includes('ticket:cancel')) {
      throw new ApplicationError('FORBIDDEN', 'Permission to cancel a kitchen ticket is required.');
    }
    return Object.freeze({ ...ticket, status: nextStatus, cancelledAt: at, updatedAt: at });
  }

  throw new ApplicationError('CONFLICT_STATE', 'Kitchen ticket cannot transition from ' + ticket.status + ' to ' + nextStatus + '.');
}
