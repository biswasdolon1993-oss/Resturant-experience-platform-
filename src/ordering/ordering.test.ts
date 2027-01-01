import test from 'node:test';
import assert from 'node:assert/strict';
import { OrderingService, type CustomerOrder, type OrderLine, type OrderRepository, type OrderScope } from './ordering.ts';
import { CatalogService, type CatalogRepository, type MenuCategory, type MenuItem, type CustomizationGroup } from '../catalog/catalog.ts';
import type { GuestContext, StaffContext } from '../shared-kernel/request-context.ts';
import { ApplicationError } from '../shared-kernel/errors.ts';

const guest: GuestContext = {
  actorType: 'GUEST', tenantId: 'tenant-a', outletId: 'outlet-a',
  serviceUnitId: 'table-a', serviceUnitType: 'TABLE', serviceUnitSessionId: 'guest-session-a',
  role: 'guest', permissions: ['menu:read', 'order:create', 'order:read:own', 'order:modify:own'],
};
const deniedGuest: GuestContext = { ...guest, permissions: ['menu:read'] };
const category: MenuCategory = {
  categoryId: 'cat-a', tenantId: 'tenant-a', outletId: 'outlet-a', name: 'Mains', sortOrder: 0, active: true,
};
const groups: readonly CustomizationGroup[] = [{
  groupId: 'portion', name: 'Portion', required: true, minSelections: 1, maxSelections: 1,
  options: [
    { optionId: 'half', name: 'Half', priceDeltaMinorUnits: 0, active: true },
    { optionId: 'full', name: 'Full', priceDeltaMinorUnits: 1200, active: true },
  ],
}];
const item: MenuItem = {
  itemId: 'item-a', tenantId: 'tenant-a', outletId: 'outlet-a', categoryId: 'cat-a',
  stationId: 'station-a',
  name: 'Paneer bowl', description: 'House paneer bowl', basePriceMinorUnits: 18000,
  available: true, customizationGroups: groups,
};

class FakeCatalogRepository implements CatalogRepository {
  snapshotCalls = 0;
  listCategoriesCalls = 0;
  listItemsCalls = 0;
  findItemCalls = 0;

  async createCategory(_input: { tenantId: string; outletId: string; name: string; sortOrder: number }): Promise<MenuCategory> { return category; }
  async listCategories(_tenantId: string, _outletId: string): Promise<readonly MenuCategory[]> {
    this.listCategoriesCalls += 1;
    return [category];
  }
  async findCategory(_tenantId: string, _outletId: string, _categoryId: string): Promise<MenuCategory | null> { return category; }
  async findActiveKitchenStation(tenantId: string, outletId: string, stationId: string): Promise<boolean> {
    return tenantId === item.tenantId && outletId === item.outletId && stationId === item.stationId;
  }
  async createItem(_input: { tenantId: string; outletId: string; categoryId: string; stationId: string; name: string; description: string; basePriceMinorUnits: number; customizationGroups: readonly CustomizationGroup[] }): Promise<MenuItem> { return item; }
  async findItem(_tenantId: string, _outletId: string, itemId: string): Promise<MenuItem | null> {
    this.findItemCalls += 1;
    return itemId === item.itemId ? item : null;
  }
  async findItemSnapshot(tenantId: string, outletId: string, itemId: string): Promise<MenuItem | null> {
    this.snapshotCalls += 1;
    return tenantId === item.tenantId && outletId === item.outletId && itemId === item.itemId ? item : null;
  }
  async listItems(_tenantId: string, _outletId: string): Promise<readonly MenuItem[]> {
    this.listItemsCalls += 1;
    return [item];
  }
  async listOrderableItems(tenantId: string, outletId: string): Promise<readonly MenuItem[]> {
    return tenantId === item.tenantId && outletId === item.outletId && item.available
      ? [item]
      : [];
  }
  async setItemAvailability(_tenantId: string, _outletId: string, _itemId: string, _available: boolean): Promise<MenuItem | null> { return item; }
}

class FakeOrderRepository implements OrderRepository {
  orders = new Map<string, CustomerOrder>();
  lastScope: OrderScope | null = null;
  failNextWrite = false;

  async createDraft(input: OrderScope & { orderId: string; customerInstructions: string; createdAt: Date }): Promise<CustomerOrder> {
    const order: CustomerOrder = Object.freeze({
      ...input, status: 'DRAFT', version: 1, subtotalMinorUnits: 0,
      lines: Object.freeze([]), updatedAt: input.createdAt, submittedAt: null,
    });
    this.orders.set(order.orderId, order);
    return order;
  }
  async findOwn(input: OrderScope & { orderId: string }): Promise<CustomerOrder | null> {
    this.lastScope = input;
    const order = this.orders.get(input.orderId);
    return order && order.tenantId === input.tenantId && order.outletId === input.outletId &&
      order.serviceUnitId === input.serviceUnitId && order.serviceUnitType === input.serviceUnitType &&
      order.serviceUnitSessionId === input.serviceUnitSessionId ? order : null;
  }
  async addLine(input: OrderScope & { orderId: string; expectedVersion: number; line: OrderLine }): Promise<CustomerOrder | null> {
    this.lastScope = input;
    const current = await this.findOwn(input);
    if (!current || current.status !== 'DRAFT' || current.version !== input.expectedVersion) return null;
    if (this.failNextWrite) { this.failNextWrite = false; return null; }
    const updated: CustomerOrder = Object.freeze({
      ...current, version: current.version + 1,
      subtotalMinorUnits: current.subtotalMinorUnits + input.line.lineTotalMinorUnits,
      lines: Object.freeze([...current.lines, input.line]),
      updatedAt: new Date('2026-01-01T00:00:01.000Z'),
    });
    this.orders.set(updated.orderId, updated);
    return updated;
  }
  async submit(input: OrderScope & { orderId: string; expectedVersion: number; submittedAt: Date }): Promise<CustomerOrder | null> {
    this.lastScope = input;
    const current = await this.findOwn(input);
    if (!current || current.status !== 'DRAFT' || current.version !== input.expectedVersion || current.lines.length === 0) return null;
    const updated: CustomerOrder = Object.freeze({
      ...current, status: 'SUBMITTED', version: current.version + 1,
      lines: Object.freeze(current.lines.map((line) => Object.freeze({ ...line, status: 'SUBMITTED' as const }))),
      updatedAt: input.submittedAt, submittedAt: input.submittedAt,
    });
    this.orders.set(updated.orderId, updated);
    return updated;
  }
  async cancelDraft(input: OrderScope & { orderId: string; expectedVersion: number; cancelledAt: Date }): Promise<CustomerOrder | null> {
    this.lastScope = input;
    const current = await this.findOwn(input);
    if (!current || current.status !== 'DRAFT' || current.version !== input.expectedVersion) return null;
    const updated: CustomerOrder = Object.freeze({
      ...current, status: 'CANCELLED', version: current.version + 1,
      lines: Object.freeze(current.lines.map((line) => Object.freeze({ ...line, status: 'CANCELLED' as const }))),
      updatedAt: input.cancelledAt,
    });
    this.orders.set(updated.orderId, updated);
    return updated;
  }

  async serveLine(input: {
    context: StaffContext;
    orderId: string;
    lineId: string;
    clientRequestId: string;
    servedAt: Date;
    authorizeScope: (context: StaffContext, serviceUnitId: string, transaction: unknown) => Promise<boolean>;
  }): Promise<CustomerOrder | null> {
    const current = this.orders.get(input.orderId);
    if (!current || current.tenantId !== input.context.tenantId || current.outletId !== input.context.outletId) return null;
    if (!await input.authorizeScope(input.context, current.serviceUnitId, {})) {
      throw new ApplicationError('FORBIDDEN', 'Table scope denied.');
    }
    const line = current.lines.find((entry) => entry.lineId === input.lineId);
    if (!line) return null;
    if (line.status === 'SERVED') return current;
    if (line.status !== 'READY') throw new ApplicationError('CONFLICT_STATE', 'Only a READY order line can be served.');
    const updated: CustomerOrder = Object.freeze({
      ...current,
      version: current.version + 1,
      lines: Object.freeze(current.lines.map((entry) =>
        entry.lineId === input.lineId ? Object.freeze({ ...entry, status: 'SERVED' as const }) : entry)),
      updatedAt: input.servedAt,
    });
    this.orders.set(updated.orderId, updated);
    return updated;
  }
}
function expectError(promise: Promise<unknown>, code: string): Promise<void> {
  return assert.rejects(promise, (error: unknown) => {
    assert.ok(error instanceof ApplicationError);
    assert.equal(error.code, code);
    return true;
  });
}
function setup() {
  const orders = new FakeOrderRepository();
  const catalogRepository = new FakeCatalogRepository();
  const catalog = new CatalogService(catalogRepository);
  return {
    orders,
    catalogRepository,
    service: new OrderingService(orders, catalog, () => new Date('2026-01-01T00:00:00.000Z')),
  };
}

test('creates a draft with server-derived tenant, outlet and guest-session scope', async () => {
  const { orders, service } = setup();
  const draft = await service.createDraft(guest, { customerInstructions: '  No onion  ' });
  assert.equal(draft.status, 'DRAFT');
  assert.equal(draft.customerInstructions, 'No onion');
  assert.equal(draft.tenantId, guest.tenantId);
  assert.equal(draft.outletId, guest.outletId);
  assert.equal(draft.serviceUnitSessionId, guest.serviceUnitSessionId);
  assert.equal(orders.orders.size, 1);
});
test('requires order:create permission to create a draft', async () => {
  const { service, orders } = setup();
  await expectError(service.createDraft(deniedGuest), 'FORBIDDEN');
  assert.equal(orders.orders.size, 0);
});
test('adds catalog-validated options and server-calculated price', async () => {
  const { service } = setup();
  const draft = await service.createDraft(guest);
  const updated = await service.addLine(guest, draft.orderId, {
    itemId: 'item-a', quantity: 2, customizations: [{ groupId: 'portion', optionIds: ['full'] }],
    customerInstructions: 'Sauce on side',
  });
  assert.equal(updated.lines.length, 1);
  assert.equal(updated.lines[0].unitPriceMinorUnits, 19200);
  assert.equal(updated.lines[0].lineTotalMinorUnits, 38400);
  assert.equal(updated.subtotalMinorUnits, 38400);
  assert.equal(updated.lines[0].snapshot.itemName, 'Paneer bowl');
  assert.equal(updated.lines[0].snapshot.stationId, 'station-a');
  assert.deepEqual(updated.lines[0].snapshot.customizations[0].optionNames, ['Full']);
  assert.equal(updated.lines[0].customerInstructions, 'Sauce on side');
  assert.ok(Object.isFrozen(updated.lines[0].snapshot));
});
test('rejects a legacy menu item without a kitchen station before persisting an order line', async () => {
  const orders = new FakeOrderRepository();
  const catalog = {
    getPricedItemSnapshot: async () => ({
      item: { ...item, stationId: null },
      pricing: {
        itemId: item.itemId,
        basePriceMinorUnits: item.basePriceMinorUnits,
        customizationPriceDeltaMinorUnits: 0,
        unitPriceMinorUnits: item.basePriceMinorUnits,
        selectedCustomizations: [],
      },
    }),
  } as unknown as CatalogService;
  const service = new OrderingService(orders, catalog);
  const draft = await service.createDraft(guest);

  await expectError(service.addLine(guest, draft.orderId, {
    itemId: item.itemId,
    quantity: 1,
    customizations: [],
  }), 'CONFLICT_STATE');

  assert.equal(orders.orders.get(draft.orderId)?.lines.length, 0);
});

test('addLine obtains item details and price through exactly one catalog snapshot read', async () => {
  const { service, catalogRepository } = setup();
  const draft = await service.createDraft(guest);

  const updated = await service.addLine(guest, draft.orderId, {
    itemId: 'item-a',
    quantity: 1,
    customizations: [{ groupId: 'portion', optionIds: ['full'] }],
  });

  assert.equal(updated.lines[0].snapshot.itemName, 'Paneer bowl');
  assert.equal(updated.lines[0].unitPriceMinorUnits, 19200);
  assert.equal(catalogRepository.snapshotCalls, 1);
  assert.equal(catalogRepository.listCategoriesCalls, 0);
  assert.equal(catalogRepository.listItemsCalls, 0);
  assert.equal(catalogRepository.findItemCalls, 0);
});

test('stores immutable descriptive and price snapshots on the order line', async () => {
  const { service } = setup();
  const draft = await service.createDraft(guest);
  const saved = await service.addLine(guest, draft.orderId, {
    itemId: 'item-a', quantity: 1, customizations: [{ groupId: 'portion', optionIds: ['half'] }],
  });
  assert.equal(saved.lines[0].snapshot.itemName, 'Paneer bowl');
  assert.equal(saved.lines[0].snapshot.stationId, 'station-a');
  assert.equal(saved.lines[0].snapshot.basePriceMinorUnits, 18000);
  assert.equal(saved.lines[0].snapshot.customizations[0].optionNames[0], 'Half');
  assert.ok(Object.isFrozen(saved.lines[0].snapshot.customizations[0].optionNames));
});
test('another guest session cannot read or modify the order', async () => {
  const { service, orders } = setup();
  const draft = await service.createDraft(guest);
  const otherGuest = { ...guest, serviceUnitSessionId: 'other-session' };
  await expectError(service.getOwn(otherGuest, draft.orderId), 'NOT_FOUND');
  await expectError(service.addLine(otherGuest, draft.orderId, {
    itemId: 'item-a', quantity: 1, customizations: [{ groupId: 'portion', optionIds: ['half'] }],
  }), 'NOT_FOUND');
  assert.equal(orders.orders.get(draft.orderId)?.lines.length, 0);
});
test('all repository lookups use context-derived tenant, outlet and session scope', async () => {
  const { service, orders } = setup();
  const draft = await service.createDraft(guest);
  await service.getOwn(guest, draft.orderId);
  assert.equal(orders.lastScope?.tenantId, guest.tenantId);
  assert.equal(orders.lastScope?.outletId, guest.outletId);
  assert.equal(orders.lastScope?.serviceUnitSessionId, guest.serviceUnitSessionId);
});
test('rejects invalid quantity and oversized instructions before persistence', async () => {
  const { service, orders } = setup();
  const draft = await service.createDraft(guest);
  await expectError(service.addLine(guest, draft.orderId, { itemId: 'item-a', quantity: 0, customizations: [] }), 'VALIDATION_FAILED');
  await expectError(service.createDraft(guest, { customerInstructions: 'x'.repeat(1001) }), 'VALIDATION_FAILED');
  assert.equal(orders.orders.get(draft.orderId)?.lines.length, 0);
});
test('rejects missing or unavailable menu items', async () => {
  const { service } = setup();
  const draft = await service.createDraft(guest);
  await expectError(service.addLine(guest, draft.orderId, { itemId: 'missing', quantity: 1, customizations: [] }), 'NOT_FOUND');
});
test('rejects invalid customizations through the catalog pricing service', async () => {
  const { service } = setup();
  const draft = await service.createDraft(guest);
  await expectError(service.addLine(guest, draft.orderId, {
    itemId: 'item-a', quantity: 1, customizations: [{ groupId: 'portion', optionIds: ['unknown'] }],
  }), 'VALIDATION_FAILED');
});
test('fails closed when the repository reports a stale draft version', async () => {
  const { service, orders } = setup();
  const draft = await service.createDraft(guest);
  orders.failNextWrite = true;
  await expectError(service.addLine(guest, draft.orderId, {
    itemId: 'item-a', quantity: 1, customizations: [{ groupId: 'portion', optionIds: ['half'] }],
  }), 'CONFLICT_STATE');
  assert.equal(orders.orders.get(draft.orderId)?.lines.length, 0);
});
test('prevents empty submission and modification after submission', async () => {
  const { service } = setup();
  const empty = await service.createDraft(guest);
  await expectError(service.submit(guest, empty.orderId), 'CONFLICT_STATE');
  const draft = await service.createDraft(guest);
  await service.addLine(guest, draft.orderId, {
    itemId: 'item-a', quantity: 1, customizations: [{ groupId: 'portion', optionIds: ['half'] }],
  });
  const submitted = await service.submit(guest, draft.orderId);
  assert.equal(submitted.status, 'SUBMITTED');
  assert.equal(submitted.lines[0].status, 'SUBMITTED');
  await expectError(service.addLine(guest, draft.orderId, {
    itemId: 'item-a', quantity: 1, customizations: [{ groupId: 'portion', optionIds: ['half'] }],
  }), 'CONFLICT_STATE');
});
test('guest can cancel a draft but cannot cancel a submitted order', async () => {
  const { service } = setup();
  const draft = await service.createDraft(guest);
  const cancelled = await service.cancelDraft(guest, draft.orderId);
  assert.equal(cancelled.status, 'CANCELLED');
  const second = await service.createDraft(guest);
  await service.addLine(guest, second.orderId, {
    itemId: 'item-a', quantity: 1, customizations: [{ groupId: 'portion', optionIds: ['half'] }],
  });
  await service.submit(guest, second.orderId);
  await expectError(service.cancelDraft(guest, second.orderId), 'CONFLICT_STATE');
});
test('validates IDs and returns not-found for unknown orders', async () => {
  const { service } = setup();
  await expectError(service.getOwn(guest, ''), 'VALIDATION_FAILED');
  await expectError(service.getOwn(guest, 'unknown'), 'NOT_FOUND');
});

const waiterContext: StaffContext = {
  actorType: 'STAFF', accountId: 'waiter-a', tenantId: 'tenant-a', outletId: 'outlet-a',
  role: 'waiter', permissions: ['line:serve'], sessionId: 'staff-session-a',
  shiftId: 'shift-a', verifiedAt: 1767000000000,
  deviceVerification: 'VERIFIED', networkVerification: 'NOT_REQUIRED', contextVersion: 1,
};

test('serving fails closed until a verified table-scope authorizer is supplied', async () => {
  const { orders, service } = setup();
  const draft = await service.createDraft(guest);
  const withLine = await service.addLine(guest, draft.orderId, {
    itemId: 'item-a', quantity: 1, customizations: [{ groupId: 'portion', optionIds: ['half'] }],
  });
  await service.submit(guest, draft.orderId);
  const submitted = orders.orders.get(draft.orderId)!;
  orders.orders.set(draft.orderId, Object.freeze({
    ...submitted,
    lines: Object.freeze(submitted.lines.map((line) => Object.freeze({ ...line, status: 'READY' as const }))),
  }));
  await expectError(service.serveLine(waiterContext, draft.orderId, withLine.lines[0].lineId,
    '11111111-1111-4111-8111-111111111111'), 'FORBIDDEN');
});

test('serving requires line:serve and a positive table-scope decision', async () => {
  const orders = new FakeOrderRepository();
  const catalogRepository = new FakeCatalogRepository();
  const service = new OrderingService(
    orders,
    new CatalogService(catalogRepository),
    () => new Date('2026-01-01T00:00:00.000Z'),
    async () => false,
  );
  const draft = await service.createDraft(guest);
  const withLine = await service.addLine(guest, draft.orderId, {
    itemId: 'item-a', quantity: 1, customizations: [{ groupId: 'portion', optionIds: ['half'] }],
  });
  await service.submit(guest, draft.orderId);
  const submitted = orders.orders.get(draft.orderId)!;
  orders.orders.set(draft.orderId, Object.freeze({
    ...submitted,
    lines: Object.freeze(submitted.lines.map((line) => Object.freeze({ ...line, status: 'READY' as const }))),
  }));
  await expectError(service.serveLine({ ...waiterContext, permissions: [] },
    draft.orderId, withLine.lines[0].lineId, '11111111-1111-4111-8111-111111111111'), 'FORBIDDEN');
  await expectError(service.serveLine(waiterContext,
    draft.orderId, withLine.lines[0].lineId, '22222222-2222-4222-8222-222222222222'), 'FORBIDDEN');
});

test('authorized staff can serve a READY line through the injected table-scope guard', async () => {
  const orders = new FakeOrderRepository();
  const catalogRepository = new FakeCatalogRepository();
  const service = new OrderingService(
    orders,
    new CatalogService(catalogRepository),
    () => new Date('2026-01-01T00:00:00.000Z'),
    async (context, serviceUnitId) =>
      context.accountId === 'waiter-a' && serviceUnitId === 'table-a',
  );
  const draft = await service.createDraft(guest);
  const withLine = await service.addLine(guest, draft.orderId, {
    itemId: 'item-a', quantity: 1, customizations: [{ groupId: 'portion', optionIds: ['half'] }],
  });
  await service.submit(guest, draft.orderId);
  const submitted = orders.orders.get(draft.orderId)!;
  orders.orders.set(draft.orderId, Object.freeze({
    ...submitted,
    lines: Object.freeze(submitted.lines.map((line) => Object.freeze({ ...line, status: 'READY' as const }))),
  }));
  const scopedService = new OrderingService(
    orders,
    new CatalogService(catalogRepository),
    () => new Date('2026-01-01T00:00:02.000Z'),
    async (context, serviceUnitId) =>
      context.accountId === 'waiter-a' && serviceUnitId === 'table-a',
  );
  const served = await scopedService.serveLine(
    waiterContext, draft.orderId, withLine.lines[0].lineId,
    '11111111-1111-4111-8111-111111111111',
  );
  assert.equal(served.lines[0].status, 'SERVED');
});
