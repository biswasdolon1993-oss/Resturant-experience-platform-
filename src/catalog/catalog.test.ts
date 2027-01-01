import test from 'node:test';
import assert from 'node:assert/strict';
import {
  CatalogService,
  type CatalogRepository,
  type CustomizationGroup,
  type MenuCategory,
  type MenuItem,
} from './catalog.ts';
import type { GuestContext, StaffContext } from '../shared-kernel/request-context.ts';
import { ApplicationError } from '../shared-kernel/errors.ts';

const owner: StaffContext = {
  actorType: 'STAFF', accountId: 'staff-a', tenantId: 'tenant-a', outletId: 'outlet-a',
  role: 'owner', permissions: ['menu:write'], sessionId: 'session-a', shiftId: null,
  verifiedAt: 1, deviceVerification: 'NOT_REQUIRED', networkVerification: 'NOT_REQUIRED',
  contextVersion: 1,
};
const manager: StaffContext = { ...owner, role: 'manager' };
const waiter: StaffContext = { ...owner, role: 'waiter', permissions: [] };
const guest: GuestContext = {
  actorType: 'GUEST', tenantId: 'tenant-a', outletId: 'outlet-a', serviceUnitId: 'table-a',
  serviceUnitType: 'TABLE', serviceUnitSessionId: 'guest-session-a', role: 'guest',
  permissions: ['menu:read'],
};
const category: MenuCategory = {
  categoryId: 'cat-a', tenantId: 'tenant-a', outletId: 'outlet-a',
  name: 'Mains', sortOrder: 0, active: true,
};
const groups: readonly CustomizationGroup[] = [{
  groupId: 'portion', name: 'Portion', required: true, minSelections: 1, maxSelections: 1,
  options: [
    { optionId: 'half', name: 'Half', priceDeltaMinorUnits: 0, active: true },
    { optionId: 'full', name: 'Full', priceDeltaMinorUnits: 1200, active: true },
  ],
}, {
  groupId: 'extras', name: 'Extras', required: false, minSelections: 0, maxSelections: 2,
  options: [
    { optionId: 'cheese', name: 'Extra cheese', priceDeltaMinorUnits: 250, active: true },
    { optionId: 'egg', name: 'Egg', priceDeltaMinorUnits: 300, active: true },
    { optionId: 'old', name: 'Unavailable topping', priceDeltaMinorUnits: 100, active: false },
  ],
}];
const item: MenuItem = {
  itemId: 'item-a', tenantId: 'tenant-a', outletId: 'outlet-a', categoryId: 'cat-a',
  stationId: 'station-a', name: 'Paneer bowl', description: 'House paneer bowl', basePriceMinorUnits: 18000,
  available: true, customizationGroups: groups,
};

class FakeRepository implements CatalogRepository {
  categories = new Map([[category.categoryId, category]]);
  items = new Map([[item.itemId, item]]);
  activeStations = new Set(['station-a']);
  lastScope: readonly string[] = [];

  async createCategory(input: { tenantId: string; outletId: string; name: string; sortOrder: number }): Promise<MenuCategory> {
    this.lastScope = [input.tenantId, input.outletId];
    const result = { ...category, ...input, categoryId: 'cat-new' };
    this.categories.set(result.categoryId, result);
    return result;
  }
  async listCategories(tenantId: string, outletId: string): Promise<readonly MenuCategory[]> {
    this.lastScope = [tenantId, outletId];
    return [...this.categories.values()].filter((value) => value.tenantId === tenantId && value.outletId === outletId);
  }
  async findCategory(tenantId: string, outletId: string, categoryId: string): Promise<MenuCategory | null> {
    this.lastScope = [tenantId, outletId];
    const found = this.categories.get(categoryId);
    return found?.tenantId === tenantId && found.outletId === outletId ? found : null;
  }
  async findActiveKitchenStation(tenantId: string, outletId: string, stationId: string): Promise<boolean> {
    this.lastScope = [tenantId, outletId, stationId];
    return tenantId === 'tenant-a' && outletId === 'outlet-a' && this.activeStations.has(stationId);
  }
  async createItem(input: {
    tenantId: string; outletId: string; categoryId: string; stationId: string; name: string; description: string;
    basePriceMinorUnits: number; customizationGroups: readonly CustomizationGroup[];
  }): Promise<MenuItem> {
    this.lastScope = [input.tenantId, input.outletId];
    const result: MenuItem = { ...item, ...input, itemId: 'item-new' };
    this.items.set(result.itemId, result);
    return result;
  }
  async findItem(tenantId: string, outletId: string, itemId: string): Promise<MenuItem | null> {
    this.lastScope = [tenantId, outletId];
    const found = this.items.get(itemId);
    return found?.tenantId === tenantId && found.outletId === outletId ? found : null;
  }
  async findItemSnapshot(tenantId: string, outletId: string, itemId: string): Promise<MenuItem | null> {
    this.lastScope = [tenantId, outletId];
    const found = this.items.get(itemId);
    return found?.tenantId === tenantId && found.outletId === outletId ? found : null;
  }
  async listItems(tenantId: string, outletId: string): Promise<readonly MenuItem[]> {
    this.lastScope = [tenantId, outletId];
    return [...this.items.values()].filter((value) => value.tenantId === tenantId && value.outletId === outletId);
  }
  async listOrderableItems(tenantId: string, outletId: string): Promise<readonly MenuItem[]> {
    this.lastScope = [tenantId, outletId];
    return [...this.items.values()].filter((value) =>
      value.tenantId === tenantId && value.outletId === outletId &&
      value.available && value.stationId !== null && this.activeStations.has(value.stationId));
  }
  async setItemAvailability(tenantId: string, outletId: string, itemId: string, available: boolean): Promise<MenuItem | null> {
    this.lastScope = [tenantId, outletId];
    const found = await this.findItem(tenantId, outletId, itemId);
    if (!found) return null;
    const updated = { ...found, available };
    this.items.set(itemId, updated);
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

test('manager and owner can create categories with context-derived tenant and outlet scope', async () => {
  const repository = new FakeRepository();
  const service = new CatalogService(repository);
  const created = await service.createCategory(manager, { name: '  Drinks  ', sortOrder: 2 });
  assert.equal(created.name, 'Drinks');
  assert.deepEqual(repository.lastScope, ['tenant-a', 'outlet-a']);
  assert.equal((await service.createCategory(owner, { name: 'Desserts' })).name, 'Desserts');
});

test('staff without menu-write cannot manage the catalog', async () => {
  const service = new CatalogService(new FakeRepository());
  await expectError(service.createCategory(waiter, { name: 'Denied' }), 'FORBIDDEN');
  await expectError(service.createItem(waiter, {
    categoryId: 'cat-a', stationId: 'station-a', name: 'Denied item', basePriceMinorUnits: 100,
  }), 'FORBIDDEN');
});

test('category and item inputs are validated before repository writes', async () => {
  const service = new CatalogService(new FakeRepository());
  await expectError(service.createCategory(owner, { name: '  ' }), 'VALIDATION_FAILED');
  await expectError(service.createCategory(owner, { name: 'Good', sortOrder: -1 }), 'VALIDATION_FAILED');
  await expectError(service.createItem(owner, {
    categoryId: 'cat-a', stationId: 'station-a', name: 'Item', basePriceMinorUnits: -1,
  }), 'VALIDATION_FAILED');
  await expectError(service.createItem(owner, {
    categoryId: 'cat-a', stationId: 'station-a', name: 'Item', basePriceMinorUnits: 1.5,
  }), 'VALIDATION_FAILED');
});

test('items require an active category in the same tenant and outlet', async () => {
  const repository = new FakeRepository();
  const service = new CatalogService(repository);
  await expectError(service.createItem(owner, {
    categoryId: 'missing', name: 'Item', basePriceMinorUnits: 100,
  }), 'NOT_FOUND');
  repository.categories.set('inactive', { ...category, categoryId: 'inactive', active: false });
  await expectError(service.createItem(owner, {
    categoryId: 'inactive', name: 'Item', basePriceMinorUnits: 100,
  }), 'NOT_FOUND');
  assert.deepEqual(repository.lastScope, ['tenant-a', 'outlet-a']);
});

test('item creation validates customization group limits and unique identifiers', async () => {
  const service = new CatalogService(new FakeRepository());
  const invalid = { ...groups[0], minSelections: 2, maxSelections: 1 };
  await expectError(service.createItem(owner, {
    categoryId: 'cat-a', stationId: 'station-a', name: 'Invalid', basePriceMinorUnits: 100, customizationGroups: [invalid],
  }), 'VALIDATION_FAILED');
  await expectError(service.createItem(owner, {
    categoryId: 'cat-a', stationId: 'station-a', name: 'Invalid', basePriceMinorUnits: 100,
    customizationGroups: [groups[0], groups[0]],
  }), 'VALIDATION_FAILED');
  await expectError(service.createItem(owner, {
    categoryId: 'cat-a', stationId: 'station-a', name: 'Invalid optional group', basePriceMinorUnits: 100,
    customizationGroups: [{ ...groups[1], minSelections: 1 }],
  }), 'VALIDATION_FAILED');
});


test('new menu items require an active kitchen station in the same outlet', async () => {
  const repository = new FakeRepository();
  const service = new CatalogService(repository);
  const created = await service.createItem(owner, {
    categoryId: 'cat-a', stationId: 'station-a', name: 'Assigned item', basePriceMinorUnits: 100,
  });
  assert.equal(created.stationId, 'station-a');
  assert.deepEqual(repository.lastScope, ['tenant-a', 'outlet-a']);

  repository.activeStations.delete('station-a');
  await expectError(service.createItem(owner, {
    categoryId: 'cat-a', stationId: 'station-a', name: 'Inactive station item', basePriceMinorUnits: 100,
  }), 'NOT_FOUND');
  await expectError(service.createItem(owner, {
    categoryId: 'cat-a', stationId: 'station-foreign', name: 'Foreign station item', basePriceMinorUnits: 100,
  }), 'NOT_FOUND');
});

test('unassigned legacy items remain hidden from guest menu and cannot be priced', async () => {
  const repository = new FakeRepository();
  repository.items.set('legacy-unassigned', { ...item, itemId: 'legacy-unassigned', stationId: null });
  const service = new CatalogService(repository);
  const menu = await service.listMenu(guest);
  assert.deepEqual(menu.items.map((value) => value.itemId), ['item-a']);
  await expectError(service.priceSelection(guest, 'legacy-unassigned', []), 'NOT_FOUND');
  await expectError(service.getPricedItemSnapshot(guest, 'legacy-unassigned', []), 'NOT_FOUND');
});

test('guest menu contains only available items and active categories in its own outlet', async () => {
  const repository = new FakeRepository();
  repository.categories.set('inactive', { ...category, categoryId: 'inactive', active: false });
  repository.items.set('hidden-category', { ...item, itemId: 'hidden-category', categoryId: 'inactive' });
  repository.items.set('sold-out', { ...item, itemId: 'sold-out', available: false });
  repository.items.set('foreign', { ...item, itemId: 'foreign', tenantId: 'tenant-other' });
  const service = new CatalogService(repository);
  const menu = await service.listMenu(guest);
  assert.deepEqual(menu.categories.map((value) => value.categoryId), ['cat-a']);
  assert.deepEqual(menu.items.map((value) => value.itemId), ['item-a']);
  assert.deepEqual(repository.lastScope, ['tenant-a', 'outlet-a']);
});

test('non-guest contexts cannot use the guest menu query', async () => {
  const service = new CatalogService(new FakeRepository());
  await expectError(service.listMenu({ ...guest, permissions: [] }), 'FORBIDDEN');
});

test('availability can be changed by authorized staff and is outlet scoped', async () => {
  const repository = new FakeRepository();
  const service = new CatalogService(repository);
  const updated = await service.setItemAvailability(manager, 'item-a', false);
  assert.equal(updated.available, false);
  assert.deepEqual(repository.lastScope, ['tenant-a', 'outlet-a']);
  await expectError(service.setItemAvailability(waiter, 'item-a', true), 'FORBIDDEN');
  await expectError(service.setItemAvailability(owner, 'missing', true), 'NOT_FOUND');
});

test('price calculation validates selections and computes all adjustments in minor units', async () => {
  const service = new CatalogService(new FakeRepository());
  const priced = await service.priceSelection(guest, 'item-a', [
    { groupId: 'portion', optionIds: ['full'] },
    { groupId: 'extras', optionIds: ['cheese', 'egg'] },
  ]);
  assert.equal(priced.basePriceMinorUnits, 18000);
  assert.equal(priced.customizationPriceDeltaMinorUnits, 1750);
  assert.equal(priced.unitPriceMinorUnits, 19750);
  assert.deepEqual(priced.selectedCustomizations.map((value) => value.groupId), ['portion', 'extras']);
});

test('required groups and selection bounds are enforced', async () => {
  const service = new CatalogService(new FakeRepository());
  await expectError(service.priceSelection(guest, 'item-a', [
    { groupId: 'extras', optionIds: [] },
  ]), 'VALIDATION_FAILED');
  await expectError(service.priceSelection(guest, 'item-a', [
    { groupId: 'portion', optionIds: ['half', 'full'] },
    { groupId: 'extras', optionIds: [] },
  ]), 'VALIDATION_FAILED');
});

test('duplicate, unknown and inactive options and unknown groups are rejected', async () => {
  const service = new CatalogService(new FakeRepository());
  await expectError(service.priceSelection(guest, 'item-a', [
    { groupId: 'portion', optionIds: ['half', 'half'] },
    { groupId: 'extras', optionIds: [] },
  ]), 'VALIDATION_FAILED');
  await expectError(service.priceSelection(guest, 'item-a', [
    { groupId: 'portion', optionIds: ['missing'] },
    { groupId: 'extras', optionIds: [] },
  ]), 'VALIDATION_FAILED');
  await expectError(service.priceSelection(guest, 'item-a', [
    { groupId: 'portion', optionIds: ['half'] },
    { groupId: 'extras', optionIds: ['old'] },
  ]), 'VALIDATION_FAILED');
  await expectError(service.priceSelection(guest, 'item-a', [
    { groupId: 'unknown', optionIds: [] },
  ]), 'VALIDATION_FAILED');
});

test('unavailable items and cross-outlet item IDs are not exposed for pricing', async () => {
  const repository = new FakeRepository();
  const service = new CatalogService(repository);
  repository.items.set('sold-out', { ...item, itemId: 'sold-out', available: false });
  await expectError(service.priceSelection(guest, 'sold-out', []), 'NOT_FOUND');
  repository.items.set('foreign', { ...item, itemId: 'foreign', outletId: 'outlet-other' });
  await expectError(service.priceSelection(guest, 'foreign', []), 'NOT_FOUND');
});

test('unknown group supplied alongside a complete known selection is rejected', async () => {
  const service = new CatalogService(new FakeRepository());
  await expectError(service.priceSelection(guest, 'item-a', [
    { groupId: 'portion', optionIds: ['half'] },
    { groupId: 'extras', optionIds: [] },
    { groupId: 'unknown', optionIds: [] },
  ]), 'VALIDATION_FAILED');
});


test('priced item snapshot reads item and customization data through one repository snapshot operation', async () => {
  const repository = new FakeRepository();
  let snapshotReads = 0;
  let ordinaryReads = 0;
  const originalSnapshot = repository.findItemSnapshot.bind(repository);
  const originalFind = repository.findItem.bind(repository);
  repository.findItemSnapshot = async (...args) => {
    snapshotReads += 1;
    return originalSnapshot(...args);
  };
  repository.findItem = async (...args) => {
    ordinaryReads += 1;
    return originalFind(...args);
  };
  const service = new CatalogService(repository);
  const result = await service.getPricedItemSnapshot(guest, 'item-a', [
    { groupId: 'portion', optionIds: ['full'] },
    { groupId: 'extras', optionIds: ['cheese'] },
  ]);
  assert.equal(snapshotReads, 1);
  assert.equal(ordinaryReads, 0);
  assert.equal(result.item.name, 'Paneer bowl');
  assert.equal(result.pricing.basePriceMinorUnits, 18000);
  assert.equal(result.pricing.unitPriceMinorUnits, 19450);
  assert.equal(result.item.customizationGroups[0]?.options[1]?.name, 'Full');
  assert.deepEqual(repository.lastScope, ['tenant-a', 'outlet-a', 'station-a']);
});

test('priced item snapshot rejects unavailable items and invalid selections from the same read', async () => {
  const repository = new FakeRepository();
  repository.items.set('sold-out', { ...item, itemId: 'sold-out', available: false });
  const service = new CatalogService(repository);
  await expectError(service.getPricedItemSnapshot(guest, 'sold-out', []), 'NOT_FOUND');
  await expectError(service.getPricedItemSnapshot(guest, 'item-a', [
    { groupId: 'portion', optionIds: ['missing'] },
  ]), 'VALIDATION_FAILED');
});
