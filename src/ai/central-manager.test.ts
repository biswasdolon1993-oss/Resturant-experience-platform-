import test from 'node:test';
import assert from 'node:assert/strict';
import { CentralAiManager, centralManagerInputSchema, type AiInvocationAuditRecord } from './central-manager.ts';

const context = {
  tenantId: 'tenant-1', outletId: 'outlet-1', contextVersion: 7, capturedAt: 1_800_000_000_000,
};
const request = {
  requestId: 'central-1',
  requestedByActorId: 'staff-1',
  context,
  routes: [
    {
      agentId: 'WAITER_ASSISTANT',
      input: {
        assignedServiceUnitIds: ['table-1'],
        tasks: [{ taskId: 'task-1', serviceUnitId: 'table-1', taskType: 'ASSISTANCE', status: 'OPEN', ageMinutes: 5 }],
        tableSignals: [{ serviceUnitId: 'table-1', displayName: 'Table 1', openAssistanceCount: 1, openTaskCount: 1, pendingOrderCount: 0 }],
      },
    },
    {
      agentId: 'TABLE_ASSISTANCE',
      input: { requestId: 'assistance-1', requestType: 'WATER', customerMessage: 'Water please.' },
    },
    {
      agentId: 'ORDER',
      input: {
        itemId: 'item-1', customerInstruction: 'mild spice',
        customizationGroups: [{
          groupId: 'spice-group', name: 'Spice level', minSelections: 1, maxSelections: 1,
          options: [{ optionId: 'mild-id', name: 'Mild', active: true }, { optionId: 'hot-id', name: 'Hot', active: true }],
        }],
      },
    },
  ],
};

test('Central AI Manager coordinates all three specialist agents and records outcomes', async () => {
  const records: AiInvocationAuditRecord[] = [];
  const manager = new CentralAiManager({ async record(entry) { records.push(entry); } }, undefined, () => 1234);
  const results = await manager.coordinate(request);
  assert.deepEqual(results.map((result) => result.status), ['SUGGESTED', 'SUGGESTED', 'SUGGESTED']);
  assert.deepEqual(results.map((result) => result.agentId), ['WAITER_ASSISTANT', 'TABLE_ASSISTANCE', 'ORDER']);
  assert.equal(records.length, 3);
  assert.equal(records.every((record) => record.tenantId === 'tenant-1' && record.contextVersion === 7), true);
  assert.equal(records.every((record) => record.recordedAt === 1234), true);
});

test('Central AI Manager rejects duplicate specialist routes and excessive fan-out', () => {
  assert.equal(centralManagerInputSchema.safeParse({
    ...request, routes: [request.routes[0], request.routes[0]],
  }).success, false);
  assert.equal(centralManagerInputSchema.safeParse({
    ...request, routes: [...request.routes, request.routes[0]],
  }).success, false);
});

test('Central AI Manager fails closed when the audit sink is unavailable', async () => {
  const manager = new CentralAiManager({ async record() { throw new Error('audit unavailable'); } });
  const results = await manager.coordinate({ ...request, routes: [request.routes[1]] });
  assert.equal(results[0].status, 'UNAVAILABLE');
});

test('Central AI Manager rejects unknown top-level fields', () => {
  assert.equal(centralManagerInputSchema.safeParse({ ...request, autonomousExecution: true }).success, false);
});
