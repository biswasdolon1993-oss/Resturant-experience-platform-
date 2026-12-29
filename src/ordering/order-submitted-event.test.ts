import test from 'node:test';
import assert from 'node:assert/strict';
import { ApplicationError } from '../shared-kernel/errors.ts';
import { createOrderSubmittedEvent } from './order-submitted-event.ts';

const validInput = {
  schemaVersion: 1,
  orderId: 'order-a',
  serviceUnitId: 'table-a',
  serviceUnitSessionId: 'session-a',
  submittedAt: '2026-12-29T08:30:00.000Z',
  customerInstructions: 'No cutlery',
  lines: [{
    lineId: 'line-a',
    stationId: 'station-hot',
    quantity: 2,
    unitPriceMinorUnits: 1200,
    lineTotalMinorUnits: 2400,
    customerInstructions: 'Mild spice',
    snapshot: {
      itemId: 'item-a',
      itemName: 'Paneer bowl',
      itemDescription: 'Paneer with rice',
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

function expectValidation(input: unknown): void {
  assert.throws(
    () => createOrderSubmittedEvent(input),
    (error: unknown) => error instanceof ApplicationError && error.code === 'VALIDATION_FAILED',
  );
}

test('creates a versioned OrderSubmitted payload with immutable routing and price snapshots', () => {
  const event = createOrderSubmittedEvent(validInput);
  assert.equal(event.schemaVersion, 1);
  assert.equal(event.orderId, 'order-a');
  assert.equal(event.lines[0].stationId, 'station-hot');
  assert.equal(event.lines[0].snapshot.itemName, 'Paneer bowl');
  assert.equal(event.lines[0].unitPriceMinorUnits, 1200);
  assert.ok(Object.isFrozen(event));
  assert.ok(Object.isFrozen(event.lines));
  assert.ok(Object.isFrozen(event.lines[0]));
  assert.ok(Object.isFrozen(event.lines[0].snapshot.customizations[0].optionIds));
});

test('preserves signed customization price adjustments', () => {
  const input = structuredClone(validInput);
  input.lines[0].unitPriceMinorUnits = 900;
  input.lines[0].lineTotalMinorUnits = 1800;
  input.lines[0].snapshot.customizations[0].priceDeltaMinorUnits = -100;
  const event = createOrderSubmittedEvent(input);
  assert.equal(event.lines[0].snapshot.customizations[0].priceDeltaMinorUnits, -100);
});

test('rejects an unsupported schema version or empty order', () => {
  expectValidation({ ...validInput, schemaVersion: 2 });
  expectValidation({ ...validInput, lines: [] });
});

test('rejects missing or blank kitchen station IDs', () => {
  const missing = structuredClone(validInput);
  missing.lines[0].stationId = '';
  expectValidation(missing);
  const absent = structuredClone(validInput);
  delete absent.lines[0].stationId;
  expectValidation(absent);
});

test('accepts empty item descriptions and catalog-supported 120-character customization IDs', () => {
  const input = structuredClone(validInput);
  input.lines[0].snapshot.itemDescription = '';
  input.lines[0].snapshot.customizations[0].groupId = 'g'.repeat(120);
  input.lines[0].snapshot.customizations[0].optionIds = ['o'.repeat(120)];
  const event = createOrderSubmittedEvent(input);
  assert.equal(event.lines[0].snapshot.itemDescription, '');
  assert.equal(event.lines[0].snapshot.customizations[0].groupId.length, 120);
  assert.equal(event.lines[0].snapshot.customizations[0].optionIds[0].length, 120);
});

test('rejects invalid quantities and inconsistent line totals', () => {
  const quantity = structuredClone(validInput);
  quantity.lines[0].quantity = 0;
  expectValidation(quantity);
  const total = structuredClone(validInput);
  total.lines[0].lineTotalMinorUnits = 2399;
  expectValidation(total);
});

test('rejects a unit price that disagrees with the immutable item snapshot', () => {
  const input = structuredClone(validInput);
  input.lines[0].unitPriceMinorUnits = 1100;
  input.lines[0].lineTotalMinorUnits = 2200;
  expectValidation(input);
});

test('rejects duplicate order line IDs and duplicate customization option IDs', () => {
  const duplicateLine = structuredClone(validInput);
  duplicateLine.lines.push({ ...duplicateLine.lines[0] });
  expectValidation(duplicateLine);
  const duplicateOption = structuredClone(validInput);
  duplicateOption.lines[0].snapshot.customizations[0].optionIds.push('mild');
  duplicateOption.lines[0].snapshot.customizations[0].optionNames.push('Mild');
  expectValidation(duplicateOption);
});

test('rejects malformed timestamps, IDs and oversized instructions', () => {
  expectValidation({ ...validInput, submittedAt: 'yesterday' });
  expectValidation({ ...validInput, orderId: ' ' });
  expectValidation({ ...validInput, customerInstructions: 'x'.repeat(1001) });
});
