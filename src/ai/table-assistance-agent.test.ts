import test from 'node:test';
import assert from 'node:assert/strict';
import { suggestTableAssistance, tableAssistanceInputSchema } from './table-assistance-agent.ts';

test('Table Assistance proposes an approved response category for a water request', () => {
  const result = suggestTableAssistance({
    requestId: 'request-1', requestType: 'WATER', customerMessage: 'Please bring water.',
  });
  assert.equal(result.reasonCode, 'WATER_REQUEST');
  assert.equal(result.kind, 'ASSISTANCE_CLASSIFICATION');
  assert.equal(result.targetId, 'request-1');
});

test('Table Assistance can conservatively classify an unambiguous request message', () => {\n  const result = suggestTableAssistance({\n    requestId: 'request-water', requestType: 'GENERAL', customerMessage: 'Could you bring drinking water?',\n  });\n  assert.equal(result.reasonCode, 'WATER_REQUEST');\n});\n\ntest('Table Assistance routes sensitive concerns to a human without giving advice', () => {
  const result = suggestTableAssistance({
    requestId: 'request-2', requestType: 'GENERAL', customerMessage: 'I have a severe food allergy.',
  });
  assert.equal(result.reasonCode, 'HUMAN_REVIEW_REQUIRED');
  assert.match(result.summary, /authorized human manager/u);
});

test('Table Assistance does not treat ordinary words as sensitive substrings', () => {
  const result = suggestTableAssistance({
    requestId: 'request-3', requestType: 'GENERAL', customerMessage: 'Please assist with the menu.',
  });
  assert.equal(result.reasonCode, 'GENERAL_REQUEST');
});

test('Table Assistance rejects unknown fields and oversized messages', () => {
  assert.equal(tableAssistanceInputSchema.safeParse({
    requestId: 'request-4', requestType: 'BILL', customerMessage: '', execute: true,
  }).success, false);
  assert.equal(tableAssistanceInputSchema.safeParse({
    requestId: 'request-4', requestType: 'BILL', customerMessage: 'x'.repeat(1001),
  }).success, false);
});
