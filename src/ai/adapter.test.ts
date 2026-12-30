import test from 'node:test';
import assert from 'node:assert/strict';
import {
  DeterministicNoSuggestionAdapter,
  DisabledAgentAdapter,
  invokeAgent,
  type AiAgentAdapter,
} from './adapter.ts';
import { defineAgentInputSchema } from './contracts.ts';
import { z } from 'zod';

const invocation = {
  requestId: 'request-1',
  agentId: 'ORDER' as const,
  context: {
    tenantId: 'tenant-1',
    outletId: 'outlet-1',
    contextVersion: 3,
    capturedAt: 1_800_000_000_000,
  },
  input: { itemId: 'item-1' },
};

const inputSchema = defineAgentInputSchema(
  z.object({ itemId: z.string().min(1).max(128) }).strict(),
);

test('deterministic adapter returns no suggestion without changing operational state', async () => {
  const result = await invokeAgent(
    new DeterministicNoSuggestionAdapter(),
    invocation,
    inputSchema,
  );
  assert.deepEqual(result, {
    status: 'NO_SUGGESTION',
    requestId: 'request-1',
    agentId: 'ORDER',
    contextVersion: 3,
  });
});

test('disabled adapter returns unavailable', async () => {
  const result = await invokeAgent(new DisabledAgentAdapter(), invocation, inputSchema);
  assert.equal(result.status, 'UNAVAILABLE');
});

test('invalid input is rejected before adapter execution', async () => {
  let called = false;
  const adapter: AiAgentAdapter = {
    async run() {
      called = true;
      return {};
    },
  };
  const result = await invokeAgent(
    adapter,
    { ...invocation, input: { itemId: '', extra: true } },
    inputSchema,
  );
  assert.equal(result.status, 'REJECTED_INVALID');
  assert.equal(called, false);
});

test('malformed or cross-request adapter output is rejected', async () => {
  const adapter: AiAgentAdapter = {
    async run() {
      return {
        status: 'SUGGESTED',
        requestId: 'another-request',
        agentId: 'ORDER',
        contextVersion: 3,
        proposal: {
          kind: 'ORDER_CUSTOMIZATION',
          summary: 'Add an option.',
          reasonCode: 'OPTION_MATCH',
          evidence: ['An existing option matched.'],
        },
      };
    },
  };
  const result = await invokeAgent(adapter, invocation, inputSchema);
  assert.equal(result.status, 'REJECTED_INVALID');
});

test('adapter exceptions fail closed as unavailable', async () => {
  const adapter: AiAgentAdapter = {
    async run() {
      throw new Error('provider internals must not escape');
    },
  };
  const result = await invokeAgent(adapter, invocation, inputSchema);
  assert.deepEqual(result, {
    status: 'UNAVAILABLE',
    requestId: 'request-1',
    agentId: 'ORDER',
    contextVersion: 3,
  });
});
