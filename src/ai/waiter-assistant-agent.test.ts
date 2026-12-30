import test from 'node:test';
import assert from 'node:assert/strict';
import { suggestWaiterAction, waiterAssistantInputSchema } from './waiter-assistant-agent.ts';

const base = {
  assignedServiceUnitIds: ['table-1', 'table-2'],
  tasks: [
    { taskId: 'bill-1', serviceUnitId: 'table-1', taskType: 'BILL', status: 'OPEN', ageMinutes: 30 },
    { taskId: 'assist-1', serviceUnitId: 'table-2', taskType: 'ASSISTANCE', status: 'OPEN', ageMinutes: 2 },
  ],
  tableSignals: [
    { serviceUnitId: 'table-1', displayName: 'Table 1', openAssistanceCount: 0, openTaskCount: 1, pendingOrderCount: 0 },
    { serviceUnitId: 'table-2', displayName: 'Table 2', openAssistanceCount: 1, openTaskCount: 1, pendingOrderCount: 1 },
  ],
};

test('Waiter Assistant prioritizes open assistance tasks within supplied assignment scope', () => {
  const result = suggestWaiterAction(base);
  assert.equal(result?.kind, 'WAITER_TASK');
  assert.equal(result?.targetId, 'assist-1');
  assert.equal(result?.reasonCode, 'OPEN_ASSISTANCE_TASK');
});

test('Waiter Assistant ignores confirmed tasks and can suggest a table focus', () => {
  const result = suggestWaiterAction({
    ...base,
    tasks: base.tasks.map((task) => ({ ...task, status: 'CONFIRMED' })),
  });
  assert.equal(result?.kind, 'TABLE_FOCUS');
  assert.equal(result?.targetId, 'table-2');
});

test('Waiter Assistant returns no suggestion when there is no actionable work', () => {
  assert.equal(suggestWaiterAction({ ...base, tasks: [], tableSignals: [] }), null);
});

test('Waiter Assistant rejects tasks outside assigned sections', () => {
  assert.equal(waiterAssistantInputSchema.safeParse({
    ...base,
    tasks: [{ ...base.tasks[0], serviceUnitId: 'unassigned-table' }],
  }).success, false);
});

test('Waiter Assistant rejects unknown input fields', () => {
  assert.equal(waiterAssistantInputSchema.safeParse({ ...base, canExecute: true }).success, false);
});
