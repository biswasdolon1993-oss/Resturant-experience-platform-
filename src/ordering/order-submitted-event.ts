import { ApplicationError } from '../shared-kernel/errors.ts';

export interface OrderSubmittedCustomizationSnapshot {
  readonly groupId: string;
  readonly groupName: string;
  readonly optionIds: readonly string[];
  readonly optionNames: readonly string[];
  readonly priceDeltaMinorUnits: number;
}

export interface OrderSubmittedItemSnapshot {
  readonly itemId: string;
  readonly itemName: string;
  readonly itemDescription: string;
  readonly basePriceMinorUnits: number;
  readonly customizations: readonly OrderSubmittedCustomizationSnapshot[];
}

export interface OrderSubmittedLine {
  readonly lineId: string;
  readonly stationId: string;
  readonly quantity: number;
  readonly unitPriceMinorUnits: number;
  readonly lineTotalMinorUnits: number;
  readonly customerInstructions: string;
  readonly snapshot: OrderSubmittedItemSnapshot;
}

/**
 * Immutable payload for the single OrderSubmitted event emitted when an order
 * is submitted. Tenant, outlet, event ID, aggregate type/ID and sequence belong
 * to the transactional-outbox envelope and are deliberately not duplicated.
 */
export interface OrderSubmittedEvent {
  readonly schemaVersion: 1;
  readonly orderId: string;
  readonly serviceUnitId: string;
  readonly serviceUnitSessionId: string;
  readonly submittedAt: string;
  readonly customerInstructions: string;
  readonly lines: readonly OrderSubmittedLine[];
}

function requiredText(value: unknown, field: string, maximum: number): string {
  if (typeof value !== 'string' || value.trim().length === 0 || value.length > maximum) {
    throw new ApplicationError('VALIDATION_FAILED', field + ' is invalid.');
  }
  return value.trim();
}

function nonnegativeInteger(value: unknown, field: string): number {
  if (!Number.isSafeInteger(value) || (value as number) < 0) {
    throw new ApplicationError('VALIDATION_FAILED', field + ' must be a non-negative safe integer.');
  }
  return value as number;
}

function positiveInteger(value: unknown, field: string, maximum: number): number {
  if (!Number.isSafeInteger(value) || (value as number) < 1 || (value as number) > maximum) {
    throw new ApplicationError('VALIDATION_FAILED', field + ' is outside the supported range.');
  }
  return value as number;
}

function optionalDescription(value: unknown): string {
  if (typeof value !== 'string' || value.length > 2000) {
    throw new ApplicationError('VALIDATION_FAILED', 'Item description is invalid.');
  }
  return value.trim();
}

function instructions(value: unknown, field: string): string {
  if (typeof value !== 'string' || value.length > 1000) {
    throw new ApplicationError('VALIDATION_FAILED', field + ' is invalid.');
  }
  return value.trim();
}

function timestamp(value: unknown): string {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/.test(value)) {
    throw new ApplicationError('VALIDATION_FAILED', 'Submission timestamp must be a UTC ISO timestamp.');
  }
  const parsed = new Date(value);
  if (!Number.isFinite(parsed.getTime()) || parsed.toISOString() !== value) {
    throw new ApplicationError('VALIDATION_FAILED', 'Submission timestamp is invalid.');
  }
  return value;
}

function mapCustomization(value: unknown): OrderSubmittedCustomizationSnapshot {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new ApplicationError('VALIDATION_FAILED', 'Customization snapshot is invalid.');
  }
  const raw = value as Record<string, unknown>;
  if (!Array.isArray(raw.optionIds) || !Array.isArray(raw.optionNames)
    || raw.optionIds.length !== raw.optionNames.length
    || !raw.optionIds.every((entry) => typeof entry === 'string' && entry.trim().length > 0)
    || !raw.optionNames.every((entry) => typeof entry === 'string' && entry.trim().length > 0)) {
    throw new ApplicationError('VALIDATION_FAILED', 'Customization options are invalid.');
  }
  const optionIds = raw.optionIds.map((entry) => requiredText(entry, 'Customization option ID', 120));
  const optionNames = raw.optionNames.map((entry) => requiredText(entry, 'Customization option name', 120));
  if (new Set(optionIds).size !== optionIds.length) {
    throw new ApplicationError('VALIDATION_FAILED', 'Customization option IDs must be unique.');
  }
  return Object.freeze({
    groupId: requiredText(raw.groupId, 'Customization group ID', 120),
    groupName: requiredText(raw.groupName, 'Customization group name', 120),
    optionIds: Object.freeze(optionIds),
    optionNames: Object.freeze(optionNames),
    priceDeltaMinorUnits: nonnegativeOrSignedInteger(raw.priceDeltaMinorUnits, 'Customization price adjustment'),
  });
}

function nonnegativeOrSignedInteger(value: unknown, field: string): number {
  if (!Number.isSafeInteger(value)) {
    throw new ApplicationError('VALIDATION_FAILED', field + ' must be a safe integer.');
  }
  return value as number;
}

function mapSnapshot(value: unknown): OrderSubmittedItemSnapshot {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new ApplicationError('VALIDATION_FAILED', 'Item snapshot is invalid.');
  }
  const raw = value as Record<string, unknown>;
  if (!Array.isArray(raw.customizations) || raw.customizations.length > 30) {
    throw new ApplicationError('VALIDATION_FAILED', 'Item customizations are invalid.');
  }
  const customizations = raw.customizations.map(mapCustomization);
  const basePriceMinorUnits = nonnegativeInteger(raw.basePriceMinorUnits, 'Base price');
  const adjustment = customizations.reduce((sum, group) => sum + group.priceDeltaMinorUnits, 0);
  if (!Number.isSafeInteger(adjustment) || !Number.isSafeInteger(basePriceMinorUnits + adjustment)) {
    throw new ApplicationError('VALIDATION_FAILED', 'Snapshot pricing is outside the supported range.');
  }
  return Object.freeze({
    itemId: requiredText(raw.itemId, 'Item ID', 64),
    itemName: requiredText(raw.itemName, 'Item name', 120),
    itemDescription: optionalDescription(raw.itemDescription),
    basePriceMinorUnits,
    customizations: Object.freeze(customizations),
  });
}

/** Validate and deeply freeze the JSON-safe event payload before outbox append. */
export function createOrderSubmittedEvent(input: unknown): OrderSubmittedEvent {
  if (typeof input !== 'object' || input === null || Array.isArray(input)) {
    throw new ApplicationError('VALIDATION_FAILED', 'OrderSubmitted event input must be an object.');
  }
  const raw = input as Record<string, unknown>;
  if (raw.schemaVersion !== 1 || !Array.isArray(raw.lines) || raw.lines.length < 1 || raw.lines.length > 500) {
    throw new ApplicationError('VALIDATION_FAILED', 'OrderSubmitted event version or lines are invalid.');
  }
  const lines = raw.lines.map((value): OrderSubmittedLine => {
    if (typeof value !== 'object' || value === null || Array.isArray(value)) {
      throw new ApplicationError('VALIDATION_FAILED', 'Order line event data is invalid.');
    }
    const line = value as Record<string, unknown>;
    const snapshot = mapSnapshot(line.snapshot);
    const quantity = positiveInteger(line.quantity, 'Order quantity', 99);
    const unitPriceMinorUnits = nonnegativeInteger(line.unitPriceMinorUnits, 'Unit price');
    const lineTotalMinorUnits = nonnegativeInteger(line.lineTotalMinorUnits, 'Line total');
    if (!Number.isSafeInteger(unitPriceMinorUnits * quantity)
      || unitPriceMinorUnits * quantity !== lineTotalMinorUnits) {
      throw new ApplicationError('VALIDATION_FAILED', 'Order line pricing is inconsistent.');
    }
    const adjustment = snapshot.customizations.reduce((sum, group) => sum + group.priceDeltaMinorUnits, 0);
    if (snapshot.basePriceMinorUnits + adjustment !== unitPriceMinorUnits) {
      throw new ApplicationError('VALIDATION_FAILED', 'Order line price does not match its item snapshot.');
    }
    return Object.freeze({
      lineId: requiredText(line.lineId, 'Order line ID', 64),
      stationId: requiredText(line.stationId, 'Kitchen station ID', 64),
      quantity,
      unitPriceMinorUnits,
      lineTotalMinorUnits,
      customerInstructions: instructions(line.customerInstructions, 'Line instructions'),
      snapshot,
    });
  });
  if (new Set(lines.map((line) => line.lineId)).size !== lines.length) {
    throw new ApplicationError('VALIDATION_FAILED', 'Order line IDs must be unique.');
  }
  return Object.freeze({
    schemaVersion: 1,
    orderId: requiredText(raw.orderId, 'Order ID', 64),
    serviceUnitId: requiredText(raw.serviceUnitId, 'Service unit ID', 64),
    serviceUnitSessionId: requiredText(raw.serviceUnitSessionId, 'Service unit session ID', 64),
    submittedAt: timestamp(raw.submittedAt),
    customerInstructions: instructions(raw.customerInstructions, 'Order instructions'),
    lines: Object.freeze(lines),
  });
}
