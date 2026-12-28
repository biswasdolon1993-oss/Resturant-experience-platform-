import { randomUUID } from 'node:crypto';
import type { GuestContext } from '../shared-kernel/request-context.ts';
import { ApplicationError } from '../shared-kernel/errors.ts';
import { CatalogService, type MenuItem, type SelectedCustomization } from '../catalog/catalog.ts';

export type OrderStatus = 'DRAFT' | 'SUBMITTED' | 'CANCELLED';
export type OrderLineStatus = 'DRAFT' | 'SUBMITTED' | 'CANCELLED';

export interface OrderCustomizationSnapshot {
  readonly groupId: string;
  readonly groupName: string;
  readonly optionIds: readonly string[];
  readonly optionNames: readonly string[];
  readonly priceDeltaMinorUnits: number;
}
export interface OrderLineSnapshot {
  readonly itemId: string;
  readonly itemName: string;
  readonly itemDescription: string;
  readonly basePriceMinorUnits: number;
  readonly customizations: readonly OrderCustomizationSnapshot[];
}
export interface OrderLine {
  readonly lineId: string;
  readonly orderId: string;
  readonly tenantId: string;
  readonly outletId: string;
  readonly quantity: number;
  readonly unitPriceMinorUnits: number;
  readonly lineTotalMinorUnits: number;
  readonly customerInstructions: string;
  readonly snapshot: OrderLineSnapshot;
  readonly status: OrderLineStatus;
}
export interface CustomerOrder {
  readonly orderId: string;
  readonly tenantId: string;
  readonly outletId: string;
  readonly serviceUnitId: string;
  readonly serviceUnitType: GuestContext['serviceUnitType'];
  readonly serviceUnitSessionId: string;
  readonly status: OrderStatus;
  readonly version: number;
  readonly subtotalMinorUnits: number;
  readonly customerInstructions: string;
  readonly lines: readonly OrderLine[];
  readonly createdAt: Date;
  readonly updatedAt: Date;
  readonly submittedAt: Date | null;
}
export interface CreateOrderInput { readonly customerInstructions?: string; }
export interface AddOrderLineInput {
  readonly itemId: string;
  readonly quantity: number;
  readonly customizations: readonly SelectedCustomization[];
  readonly customerInstructions?: string;
}
export interface OrderScope {
  readonly tenantId: string;
  readonly outletId: string;
  readonly serviceUnitId: string;
  readonly serviceUnitType: GuestContext['serviceUnitType'];
  readonly serviceUnitSessionId: string;
}

/** Repository implementations must enforce scope, state and version atomically. */
export interface OrderRepository {
  createDraft(input: OrderScope & {
    readonly orderId: string;
    readonly customerInstructions: string;
    readonly createdAt: Date;
  }): Promise<CustomerOrder>;
  findOwn(input: OrderScope & { readonly orderId: string }): Promise<CustomerOrder | null>;
  addLine(input: OrderScope & {
    readonly orderId: string;
    readonly expectedVersion: number;
    readonly line: OrderLine;
  }): Promise<CustomerOrder | null>;
  submit(input: OrderScope & {
    readonly orderId: string;
    readonly expectedVersion: number;
    readonly submittedAt: Date;
  }): Promise<CustomerOrder | null>;
  cancelDraft(input: OrderScope & {
    readonly orderId: string;
    readonly expectedVersion: number;
    readonly cancelledAt: Date;
  }): Promise<CustomerOrder | null>;
}

const MAX_QUANTITY = 99;
const MAX_INSTRUCTIONS = 1000;

function requireGuest(context: GuestContext, permission: 'order:create' | 'order:read:own' | 'order:modify:own'): void {
  if (context.actorType !== 'GUEST' || context.role !== 'guest' || !context.permissions.includes(permission)) {
    throw new ApplicationError('FORBIDDEN', 'This guest order operation is not permitted.');
  }
}
function cleanInstructions(value: unknown): string {
  if (value === undefined) return '';
  if (typeof value !== 'string' || value.length > MAX_INSTRUCTIONS) {
    throw new ApplicationError('VALIDATION_FAILED', 'Customer instructions are invalid.');
  }
  return value.trim();
}
function validateQuantity(value: unknown): number {
  if (!Number.isSafeInteger(value) || (value as number) < 1 || (value as number) > MAX_QUANTITY) {
    throw new ApplicationError('VALIDATION_FAILED', 'Order quantity must be an integer from 1 to 99.');
  }
  return value as number;
}
function scopeFor(context: GuestContext): OrderScope {
  return Object.freeze({
    tenantId: context.tenantId, outletId: context.outletId,
    serviceUnitId: context.serviceUnitId, serviceUnitType: context.serviceUnitType,
    serviceUnitSessionId: context.serviceUnitSessionId,
  });
}
function snapshotItem(item: MenuItem, selected: readonly SelectedCustomization[]): OrderLineSnapshot {
  const customizations = selected.map((selection): OrderCustomizationSnapshot => {
    const group = item.customizationGroups.find((candidate) => candidate.groupId === selection.groupId);
    if (!group) throw new ApplicationError('CONFLICT_STATE', 'The menu changed while the order was being prepared.');
    const selectedOptions = selection.optionIds.map((optionId) => {
      const option = group.options.find((candidate) => candidate.optionId === optionId && candidate.active);
      if (!option) throw new ApplicationError('CONFLICT_STATE', 'A selected menu option is no longer available.');
      return option;
    });
    const priceDeltaMinorUnits = selectedOptions.reduce((sum, option) => sum + option.priceDeltaMinorUnits, 0);
    if (!Number.isSafeInteger(priceDeltaMinorUnits)) {
      throw new ApplicationError('CONFLICT_STATE', 'Menu pricing changed unexpectedly.');
    }
    return Object.freeze({
      groupId: group.groupId, groupName: group.name,
      optionIds: Object.freeze(selectedOptions.map((option) => option.optionId)),
      optionNames: Object.freeze(selectedOptions.map((option) => option.name)),
      priceDeltaMinorUnits,
    });
  });
  return Object.freeze({
    itemId: item.itemId, itemName: item.name, itemDescription: item.description,
    basePriceMinorUnits: item.basePriceMinorUnits,
    customizations: Object.freeze(customizations),
  });
}

/** Deterministic guest ordering contract. Authentication and persistence are injected boundaries. */
export class OrderingService {
  private readonly repository: OrderRepository;
  private readonly catalog: CatalogService;
  private readonly now: () => Date;
  constructor(repository: OrderRepository, catalog: CatalogService, now: () => Date = () => new Date()) {
    this.repository = repository;
    this.catalog = catalog;
    this.now = now;
  }

  async createDraft(context: GuestContext, input: CreateOrderInput = {}): Promise<CustomerOrder> {
    requireGuest(context, 'order:create');
    return this.repository.createDraft({
      ...scopeFor(context), orderId: randomUUID(),
      customerInstructions: cleanInstructions(input?.customerInstructions), createdAt: this.now(),
    });
  }

  async getOwn(context: GuestContext, orderId: string): Promise<CustomerOrder> {
    requireGuest(context, 'order:read:own');
    if (typeof orderId !== 'string' || orderId.trim().length === 0) {
      throw new ApplicationError('VALIDATION_FAILED', 'Order ID is required.');
    }
    const order = await this.repository.findOwn({ ...scopeFor(context), orderId: orderId.trim() });
    if (!order) throw new ApplicationError('NOT_FOUND', 'Order not found.');
    return order;
  }

  async addLine(context: GuestContext, orderId: string, input: AddOrderLineInput): Promise<CustomerOrder> {
    requireGuest(context, 'order:modify:own');
    if (typeof orderId !== 'string' || orderId.trim().length === 0) {
      throw new ApplicationError('VALIDATION_FAILED', 'Order ID is required.');
    }
    const quantity = validateQuantity(input?.quantity);
    const itemId = typeof input?.itemId === 'string' ? input.itemId.trim() : '';
    if (!itemId) throw new ApplicationError('VALIDATION_FAILED', 'Menu item ID is required.');
    if (!Array.isArray(input.customizations)) {
      throw new ApplicationError('VALIDATION_FAILED', 'Menu customizations are invalid.');
    }
    const customerInstructions = cleanInstructions(input.customerInstructions);
    const scope = scopeFor(context);
    const order = await this.repository.findOwn({ ...scope, orderId: orderId.trim() });
    if (!order) throw new ApplicationError('NOT_FOUND', 'Order not found.');
    if (order.status !== 'DRAFT') throw new ApplicationError('CONFLICT_STATE', 'Only draft orders can be modified.');

    const menu = await this.catalog.listMenu(context);
    const item = menu.items.find((candidate) => candidate.itemId === itemId);
    if (!item) throw new ApplicationError('NOT_FOUND', 'Available menu item not found.');
    const pricing = await this.catalog.priceSelection(context, itemId, input.customizations);
    const snapshot = snapshotItem(item, pricing.selectedCustomizations);
    const snapshotAdjustment = snapshot.customizations.reduce((sum, group) => sum + group.priceDeltaMinorUnits, 0);
    if (!Number.isSafeInteger(snapshotAdjustment) ||
        pricing.basePriceMinorUnits !== snapshot.basePriceMinorUnits ||
        snapshot.basePriceMinorUnits + snapshotAdjustment !== pricing.unitPriceMinorUnits) {
      throw new ApplicationError('CONFLICT_STATE', 'The menu changed while the order was being prepared. Refresh and try again.');
    }
    const lineTotalMinorUnits = pricing.unitPriceMinorUnits * quantity;
    if (!Number.isSafeInteger(lineTotalMinorUnits)) {
      throw new ApplicationError('VALIDATION_FAILED', 'Order line total is outside the supported range.');
    }
    const line: OrderLine = Object.freeze({
      lineId: randomUUID(), orderId: order.orderId, tenantId: context.tenantId, outletId: context.outletId,
      quantity, unitPriceMinorUnits: pricing.unitPriceMinorUnits, lineTotalMinorUnits,
      customerInstructions, snapshot, status: 'DRAFT',
    });
    const updated = await this.repository.addLine({
      ...scope, orderId: order.orderId, expectedVersion: order.version, line,
    });
    if (!updated) throw new ApplicationError('CONFLICT_STATE', 'The order changed. Refresh and try again.');
    return updated;
  }

  async submit(context: GuestContext, orderId: string): Promise<CustomerOrder> {
    requireGuest(context, 'order:modify:own');
    if (typeof orderId !== 'string' || orderId.trim().length === 0) {
      throw new ApplicationError('VALIDATION_FAILED', 'Order ID is required.');
    }
    const scope = scopeFor(context);
    const order = await this.repository.findOwn({ ...scope, orderId: orderId.trim() });
    if (!order) throw new ApplicationError('NOT_FOUND', 'Order not found.');
    if (order.status !== 'DRAFT') throw new ApplicationError('CONFLICT_STATE', 'Only draft orders can be submitted.');
    if (order.lines.length === 0) throw new ApplicationError('CONFLICT_STATE', 'An empty order cannot be submitted.');
    const submitted = await this.repository.submit({
      ...scope, orderId: order.orderId, expectedVersion: order.version, submittedAt: this.now(),
    });
    if (!submitted) throw new ApplicationError('CONFLICT_STATE', 'The order changed. Refresh and try again.');
    return submitted;
  }

  async cancelDraft(context: GuestContext, orderId: string): Promise<CustomerOrder> {
    requireGuest(context, 'order:modify:own');
    if (typeof orderId !== 'string' || orderId.trim().length === 0) {
      throw new ApplicationError('VALIDATION_FAILED', 'Order ID is required.');
    }
    const scope = scopeFor(context);
    const order = await this.repository.findOwn({ ...scope, orderId: orderId.trim() });
    if (!order) throw new ApplicationError('NOT_FOUND', 'Order not found.');
    if (order.status !== 'DRAFT') throw new ApplicationError('CONFLICT_STATE', 'Only draft orders can be cancelled by the guest.');
    const cancelled = await this.repository.cancelDraft({
      ...scope, orderId: order.orderId, expectedVersion: order.version, cancelledAt: this.now(),
    });
    if (!cancelled) throw new ApplicationError('CONFLICT_STATE', 'The order changed. Refresh and try again.');
    return cancelled;
  }
}
