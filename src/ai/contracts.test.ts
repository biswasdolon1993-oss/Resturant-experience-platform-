import test from 'node:test';
import assert from 'node:assert/strict';
import {
  aiAgentResultSchema,
  aiInvocationMetadataSchema,
  defineAgentInputSchema,
} from './contracts.ts';

test('AI invocation metadata requires tenant, outlet and positive context version', () => {
  const valid = {
    requestId: 'req-1',
    agentId: 'ORDER',
    context: {
      tenantId: 'tenant-1',
      outletId: 'outlet-1',
      contextVersion: 2,
      capturedAt: 1_800_000_000_000,
    },
  };
  assert.equal(aiInvocationMetadataSchema.safeParse(valid).success, true);
  assert.equal(aiInvocationMetadataSchema.safeParse({
    ...valid,
    context: { ...valid.context, contextVersion: 0 },
  }).success, false);
  assert.equal(aiInvocationMetadataSchema.safeParse({
    ...valid,
    unexpected: true,
  }).success, false);
});

test('AI result accepts a bounded proposal and rejects unknown fields', () => {
  const result = {
    status: 'SUGGESTED',
    requestId: 'req-2',
    agentId: 'WAITER_ASSISTANT',
    contextVersion: 4,
    proposal: {
      kind: 'TABLE_FOCUS',
      summary: 'Review Table 04 assistance request.',
      reasonCode: 'ASSISTANCE_PENDING',
      evidence: ['Table 04 has an open assistance request.'],
      targetId: 'table-04',
    },
  };
  assert.equal(aiAgentResultSchema.safeParse(result).success, true);
  assert.equal(aiAgentResultSchema.safeParse({
    ...result,
    proposal: { ...result.proposal, executeNow: true },
  }).success, false);
});

test('agent-specific input schemas reject unrecognised fields', () => {
  const schema = defineAgentInputSchema(
    // A caller supplies a strict, domain-owned DTO schema.
    (awaitImportZodObject()),
  );
  assert.equal(schema.safeParse({ itemId: 'item-1' }).success, true);
  assert.equal(schema.safeParse({ itemId: 'item-1', tenantId: 'forged' }).success, false);
});

function awaitImportZodObject() {
  // Kept synchronous so this test uses the same Node test runtime as the app.
  const { z } = requireZodForTest();
  return z.object({ itemId: z.string().min(1) }).strict();
}

function requireZodForTest() {
  return { z: (globalThis as unknown as { __unused?: never }).__unused };
}
