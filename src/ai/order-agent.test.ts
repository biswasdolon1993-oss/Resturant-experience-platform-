import test from 'node:test';
import assert from 'node:assert/strict';
import {
  orderAiInputSchema,
  orderAiResultSchema,
  suggestOrderCustomization,
} from './order-agent.ts';

const baseInput = {
  itemId: 'menu-item-1',
  customerInstruction: 'Please make it less spicy.',
  customizationGroups: [
    {
      groupId: 'spice-level',
      name: 'Spice Level',
      minSelections: 1,
      maxSelections: 1,
      options: [
        { optionId: 'mild', name: 'Mild', active: true },
        { optionId: 'medium', name: 'Medium', active: true },
        { optionId: 'hot', name: 'Hot', active: true },
      ],
    },
  ],
};

test('Order AI maps a common phrase only to an existing active option', () => {
  const result = suggestOrderCustomization(baseInput);
  assert.deepEqual(result, {
    status: 'SUGGESTED',
    itemId: 'menu-item-1',
    originalInstruction: 'Please make it less spicy.',
    suggestions: [{
      groupId: 'spice-level',
      optionIds: ['mild'],
      reasonCode: 'COMMON_PHRASE_MATCH',
    }],
  });
});

test('Order AI matches an explicitly named existing option', () => {
  const result = suggestOrderCustomization({
    ...baseInput,
    customerInstruction: 'Please choose large.',
    customizationGroups: [{
      groupId: 'portion',
      name: 'Portion',
      minSelections: 1,
      maxSelections: 1,
      options: [
        { optionId: 'regular', name: 'Regular', active: true },
        { optionId: 'large', name: 'Large', active: true },
      ],
    }],
  });
  assert.equal(result.status, 'SUGGESTED');
  if (result.status === 'SUGGESTED') {
    assert.deepEqual(result.suggestions[0].optionIds, ['large']);
    assert.equal(result.suggestions[0].reasonCode, 'OPTION_NAME_MATCH');
  }
});

test('Order AI preserves the original instruction when no option matches', () => {
  const instruction = 'Please surprise me with something special.';
  const result = suggestOrderCustomization({
    ...baseInput,
    customerInstruction: instruction,
  });
  assert.equal(result.status, 'NO_SUGGESTION');
  assert.equal(result.originalInstruction, instruction);
  assert.deepEqual(result.suggestions, []);
});

test('Order AI ignores inactive options', () => {
  const result = suggestOrderCustomization({
    ...baseInput,
    customizationGroups: [{
      ...baseInput.customizationGroups[0],
      options: [{ optionId: 'mild', name: 'Mild', active: false }],
    }],
  });
  assert.equal(result.status, 'NO_SUGGESTION');
});

test('Order AI does not guess when multiple options match one group', () => {
  const result = suggestOrderCustomization({
    ...baseInput,
    customerInstruction: 'I want mild and medium.',
    customizationGroups: [{
      groupId: 'spice-level',
      name: 'Spice Level',
      minSelections: 1,
      maxSelections: 2,
      options: [
        { optionId: 'mild', name: 'Mild', active: true },
        { optionId: 'medium', name: 'Medium', active: true },
      ],
    }],
  });
  assert.equal(result.status, 'NO_SUGGESTION');
});

test('Order AI rejects unknown fields and duplicate catalog identifiers', () => {
  assert.equal(orderAiInputSchema.safeParse({
    ...baseInput,
    tenantId: 'untrusted-tenant',
  }).success, false);

  assert.equal(orderAiInputSchema.safeParse({
    ...baseInput,
    customizationGroups: [
      ...baseInput.customizationGroups,
      baseInput.customizationGroups[0],
    ],
  }).success, false);
});

test('Order AI enforces the guest instruction length limit', () => {
  assert.equal(orderAiInputSchema.safeParse({
    ...baseInput,
    customerInstruction: 'x'.repeat(1001),
  }).success, false);
});

test('Order AI result schema rejects unsupported operational fields', () => {
  const valid = {
    status: 'SUGGESTED',
    itemId: 'menu-item-1',
    originalInstruction: 'Less spicy please',
    suggestions: [{
      groupId: 'spice-level',
      optionIds: ['mild'],
      reasonCode: 'COMMON_PHRASE_MATCH',
    }],
  };
  assert.equal(orderAiResultSchema.safeParse(valid).success, true);
  assert.equal(orderAiResultSchema.safeParse({
    ...valid,
    suggestions: [{
      ...valid.suggestions[0],
      optionIds: ['invented-option'],
      priceMinorUnits: 0,
    }],
  }).success, false);
});

test('Order AI does not turn a negated option into a positive selection', () => {
  const result = suggestOrderCustomization({
    ...baseInput,
    customerInstruction: 'Please do not make it hot.',
    customizationGroups: [{
      groupId: 'spice-level',
      name: 'Spice Level',
      minSelections: 1,
      maxSelections: 1,
      options: [{ optionId: 'hot', name: 'Hot', active: true }],
    }],
  });
  assert.equal(result.status, 'NO_SUGGESTION');
  assert.equal(result.originalInstruction, 'Please do not make it hot.');
});
