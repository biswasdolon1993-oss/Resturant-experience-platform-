import test from 'node:test';
import assert from 'node:assert/strict';
import { ApplicationError } from '../shared-kernel/errors.ts';
import { createKitchenTicket, transitionKitchenTicket } from './kitchen.ts';
import type { Permission } from '../shared-kernel/permissions.ts';

const createdAt = '2026-12-29T08:30:00.000Z';
const statusPermission: Permission = 'ticket:status:update:station';
const cancelPermission: Permission = 'ticket:cancel';

const input = {
  ticketId: 'ticket-a',
  tenantId: 'tenant-a',
  outletId: 'outlet-a',
  orderId: 'order-a',
  stationId: 'station-hot',
  createdAt,
  items: [{
    ticketItemId: 'ticket-item-a',
    lineId: 'line-a',
    quantity: 2,
    unitPriceMinorUnits: 1200,
    lineTotalMinorUnits: 2400,
    customerInstructions: 'Mild spice',
    snapshot: {
      itemId: 'item-a',
      itemName: 'Paneer bowl',
      itemDescription: '',
      basePriceMinorUnits: 1000,
      customizations: [{
        groupId: 'spice',
        groupName: 'Spice level',
        optionIds: ['mild'],
        optionNames: ['Mild'],
        priceDeltaMinorUnits: 200,
      }],
    },
  }],
};

function expectCode(action: () => unknown, code: string): void {
  assert.throws(action, (error: unknown) =>
    error instanceof ApplicationError && error.code === code);
}

test('creates an immutable queued ticket from submitted order snapshots', () => {
  const ticket = createKitchenTicket(input);
  assert.equal(ticket.status, 'QUEUED');
  assert.equal(ticket.tenantId, 'tenant-a');
  assert.equal(ticket.outletId, 'outlet-a');
  assert.equal(ticket.stationId, 'station-hot');
  assert.equal(ticket.items[0].snapshot.itemName, 'Paneer bowl');
  assert.equal(ticket.items[0].snapshot.itemDescription, '');
  assert.ok(Object.isFrozen(ticket));
  assert.ok(Object.isFrozen(ticket.items));
  assert.ok(Object.isFrozen(ticket.items[0].snapshot.customizations[0].optionIds));
});

test('rejects missing scope, station, order and item identifiers', () => {
  expectCode(() => createKitchenTicket({ ...input, tenantId: ' ' }), 'VALIDATION_FAILED');
  expectCode(() => createKitchenTicket({ ...input, stationId: '' }), 'VALIDATION_FAILED');
  expectCode(() => createKitchenTicket({ ...input, orderId: '' }), 'VALIDATION_FAILED');
  expectCode(() => createKitchenTicket({ ...input, items: [] }), 'VALIDATION_FAILED');
});

test('rejects duplicate ticket item IDs and duplicate source order line IDs', () => {
  const duplicateTicketItem = structuredClone(input);
  duplicateTicketItem.items.push({ ...duplicateTicketItem.items[0], lineId: 'line-b' });
  expectCode(() => createKitchenTicket(duplicateTicketItem), 'VALIDATION_FAILED');

  const duplicateLine = structuredClone(input);
  duplicateLine.items.push({ ...duplicateLine.items[0], ticketItemId: 'ticket-item-b' });
  expectCode(() => createKitchenTicket(duplicateLine), 'VALIDATION_FAILED');
});

test('rejects invalid quantity, pricing and timestamps', () => {
  const quantity = structuredClone(input);
  quantity.items[0].quantity = 0;
  expectCode(() => createKitchenTicket(quantity), 'VALIDATION_FAILED');

  const total = structuredClone(input);
  total.items[0].lineTotalMinorUnits = 2399;
  expectCode(() => createKitchenTicket(total), 'VALIDATION_FAILED');

  expectCode(() => createKitchenTicket({ ...input, createdAt: 'not-a-date' }), 'VALIDATION_FAILED');
});

test('allows QUEUED to IN_PREPARATION and IN_PREPARATION to READY with station status permission', () => {
  const queued = createKitchenTicket(input);
  const preparing = transitionKitchenTicket(
    queued, 'IN_PREPARATION', [statusPermission], '2026-12-29T08:31:00.000Z');
  assert.equal(preparing.status, 'IN_PREPARATION');
  assert.equal(preparing.startedAt, '2026-12-29T08:31:00.000Z');

  const ready = transitionKitchenTicket(
    preparing, 'READY', [statusPermission], '2026-12-29T08:45:00.000Z');
  assert.equal(ready.status, 'READY');
  assert.equal(ready.readyAt, '2026-12-29T08:45:00.000Z');
});

test('requires station status permission for preparation and ready transitions', () => {
  const queued = createKitchenTicket(input);
  expectCode(() => transitionKitchenTicket(
    queued, 'IN_PREPARATION', [], '2026-12-29T08:31:00.000Z'), 'FORBIDDEN');
});

test('allows cancellation from QUEUED or IN_PREPARATION only with ticket:cancel', () => {
  const queued = createKitchenTicket(input);
  expectCode(() => transitionKitchenTicket(
    queued, 'CANCELLED', [], '2026-12-29T08:31:00.000Z'), 'FORBIDDEN');
  const cancelledQueued = transitionKitchenTicket(
    queued, 'CANCELLED', [cancelPermission], '2026-12-29T08:31:00.000Z');
  assert.equal(cancelledQueued.status, 'CANCELLED');
  assert.equal(cancelledQueued.cancelledAt, '2026-12-29T08:31:00.000Z');

  const preparing = transitionKitchenTicket(
    queued, 'IN_PREPARATION', [statusPermission], '2026-12-29T08:31:00.000Z');
  const cancelledPreparing = transitionKitchenTicket(
    preparing, 'CANCELLED', [cancelPermission], '2026-12-29T08:32:00.000Z');
  assert.equal(cancelledPreparing.status, 'CANCELLED');
  assert.equal(cancelledPreparing.startedAt, '2026-12-29T08:31:00.000Z');
});

test('rejects skipped, repeated and terminal-state transitions', () => {
  const queued = createKitchenTicket(input);
  expectCode(() => transitionKitchenTicket(
    queued, 'READY', [statusPermission], '2026-12-29T08:31:00.000Z'), 'CONFLICT_STATE');
  expectCode(() => transitionKitchenTicket(
    queued, 'QUEUED', [statusPermission], '2026-12-29T08:31:00.000Z'), 'CONFLICT_STATE');

  const ready = transitionKitchenTicket(
    transitionKitchenTicket(queued, 'IN_PREPARATION', [statusPermission], '2026-12-29T08:31:00.000Z'),
    'READY', [statusPermission], '2026-12-29T08:45:00.000Z');
  expectCode(() => transitionKitchenTicket(
    ready, 'CANCELLED', [cancelPermission], '2026-12-29T08:46:00.000Z'), 'CONFLICT_STATE');
  expectCode(() => transitionKitchenTicket(
    ready, 'IN_PREPARATION', [statusPermission], '2026-12-29T08:46:00.000Z'), 'CONFLICT_STATE');
});

test('rejects backwards transition timestamps', () => {
  const queued = createKitchenTicket(input);
  expectCode(() => transitionKitchenTicket(
    queued, 'IN_PREPARATION', [statusPermission], '2026-12-29T08:29:59.000Z'), 'VALIDATION_FAILED');
});


test('rejects a kitchen item price that disagrees with its immutable snapshot', () => {
  const mismatch = structuredClone(input);
  mismatch.items[0].unitPriceMinorUnits = 1300;
  mismatch.items[0].lineTotalMinorUnits = 2600;
  expectCode(() => createKitchenTicket(mismatch), 'VALIDATION_FAILED');
});

test('rejects malformed customization snapshots', () => {
  const malformed = structuredClone(input);
  malformed.items[0].snapshot.customizations[0].optionIds = [''];
  expectCode(() => createKitchenTicket(malformed), 'VALIDATION_FAILED');
});
