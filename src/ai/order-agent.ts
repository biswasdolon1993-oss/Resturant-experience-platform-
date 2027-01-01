import { z } from 'zod';

/**
 * Order AI receives only a caller-assembled, read-only snapshot of one menu
 * item's customization rules. It has no catalog, order, database or transport
 * access. The caller remains responsible for loading a tenant/outlet-scoped
 * snapshot and applying any guest-confirmed selection through OrderingService.
 */
export const ORDER_AI_MAX_INSTRUCTION_LENGTH = 1000;

export const orderAiInputSchema = z.object({
  itemId: z.string().trim().min(1).max(128),
  customerInstruction: z.string().max(ORDER_AI_MAX_INSTRUCTION_LENGTH),
  customizationGroups: z.array(z.object({
    groupId: z.string().trim().min(1).max(128),
    name: z.string().trim().min(1).max(120),
    minSelections: z.number().int().min(0).max(50),
    maxSelections: z.number().int().min(1).max(50),
    options: z.array(z.object({
      optionId: z.string().trim().min(1).max(128),
      name: z.string().trim().min(1).max(120),
      active: z.boolean(),
    }).strict()).min(1).max(50),
  }).strict().refine(
    (group) => group.minSelections <= group.maxSelections &&
      group.maxSelections <= group.options.length,
    { message: 'Customization selection limits are invalid.' },
  )).max(30),
}).strict().superRefine((input, context) => {
  const groupIds = new Set<string>();
  for (const [groupIndex, group] of input.customizationGroups.entries()) {
    if (groupIds.has(group.groupId)) {
      context.addIssue({
        code: 'custom',
        path: ['customizationGroups', groupIndex, 'groupId'],
        message: 'Customization group IDs must be unique.',
      });
    }
    groupIds.add(group.groupId);

    const optionIds = new Set<string>();
    for (const [optionIndex, option] of group.options.entries()) {
      if (optionIds.has(option.optionId)) {
        context.addIssue({
          code: 'custom',
          path: ['customizationGroups', groupIndex, 'options', optionIndex, 'optionId'],
          message: 'Option IDs must be unique within a group.',
        });
      }
      optionIds.add(option.optionId);
    }
  }
});

export type OrderAiInput = z.infer<typeof orderAiInputSchema>;

export const orderAiSuggestionSchema = z.object({
  groupId: z.string().min(1).max(128),
  optionIds: z.array(z.string().min(1).max(128)).min(1).max(50),
  reasonCode: z.enum(['OPTION_NAME_MATCH', 'COMMON_PHRASE_MATCH']),
}).strict();

export const orderAiResultSchema = z.discriminatedUnion('status', [
  z.object({
    status: z.literal('SUGGESTED'),
    itemId: z.string().min(1).max(128),
    originalInstruction: z.string().max(ORDER_AI_MAX_INSTRUCTION_LENGTH),
    suggestions: z.array(orderAiSuggestionSchema).min(1).max(30),
  }).strict(),
  z.object({
    status: z.literal('NO_SUGGESTION'),
    itemId: z.string().min(1).max(128),
    originalInstruction: z.string().max(ORDER_AI_MAX_INSTRUCTION_LENGTH),
    suggestions: z.array(orderAiSuggestionSchema).length(0),
  }).strict(),
]);

export type OrderAiSuggestion = z.infer<typeof orderAiSuggestionSchema>;
export type OrderAiResult = z.infer<typeof orderAiResultSchema>;

function normalize(value: string): string {
  return value.toLocaleLowerCase('en').replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
}

function containsPhrase(text: string, phrase: string): boolean {
  const normalizedPhrase = normalize(phrase);
  return normalizedPhrase.length > 0 &&
    (` ${text} `).includes(` ${normalizedPhrase} `);
}

interface PhraseRule {
  readonly phrases: readonly string[];
  readonly groupTerms: readonly string[];
  readonly optionTerms: readonly string[];
}

/**
 * Small, explicit language map. Every match still resolves to an active option
 * supplied by the catalog snapshot; this map never creates option identifiers.
 */
const COMMON_PHRASE_RULES: readonly PhraseRule[] = [
  {
    phrases: ['less spicy', 'mild spice', 'not too spicy'],
    groupTerms: ['spice'],
    optionTerms: ['mild', 'less spicy', 'low spice', 'not spicy'],
  },
  {
    phrases: ['no spice', 'not spicy', 'without spice'],
    groupTerms: ['spice'],
    optionTerms: ['no spice', 'not spicy', 'none'],
  },
  {
    phrases: ['extra spicy', 'very spicy', 'make it hot'],
    groupTerms: ['spice'],
    optionTerms: ['extra hot', 'very hot', 'extra spicy', 'hot', 'high spice'],
  },
  {
    phrases: ['no onion', 'without onion'],
    groupTerms: ['onion'],
    optionTerms: ['no onion', 'without onion', 'exclude onion'],
  },
];

function matchesCommonPhrase(
  instruction: string,
  groupName: string,
  optionName: string,
): boolean {
  return COMMON_PHRASE_RULES.some((rule) =>
    rule.phrases.some((phrase) =>
      containsPhrase(instruction, phrase) &&
      !hasNegationBefore(instruction, normalize(phrase)),
    ) &&
    rule.groupTerms.some((term) => normalize(groupName).includes(term)) &&
    rule.optionTerms.some((term) => normalize(optionName) === normalize(term)),
  );
}

function hasNegationBefore(text: string, phrase: string): boolean {
  const index = text.indexOf(phrase);
  if (index < 0) return false;
  const prefix = text.slice(Math.max(0, index - 24), index);
  return /(?:\bno|\bnot|\bwithout|\bavoid|\bexclude|\bless)\s+(?:\w+\s+){0,2}$/u.test(prefix);
}

/**
 * Deterministic, conservative Order AI. It only suggests a single unambiguous
 * active option per group. The original instruction is always returned
 * verbatim, including when no option can be safely matched.
 */
export function suggestOrderCustomization(value: unknown): OrderAiResult {
  const input = orderAiInputSchema.parse(value);
  const instruction = normalize(input.customerInstruction);
  const suggestions: OrderAiSuggestion[] = [];

  if (instruction.length > 0) {
    for (const group of input.customizationGroups) {
      const matches: Array<{ optionId: string; reasonCode: OrderAiSuggestion['reasonCode'] }> = [];

      for (const option of group.options) {
        if (!option.active) continue;

        const optionName = normalize(option.name);
        const exactMatch = containsPhrase(instruction, optionName) &&
          !hasNegationBefore(instruction, optionName);
        const commonPhraseMatch = matchesCommonPhrase(instruction, group.name, option.name);

        if (exactMatch || commonPhraseMatch) {
          matches.push({
            optionId: option.optionId,
            reasonCode: commonPhraseMatch ? 'COMMON_PHRASE_MATCH' : 'OPTION_NAME_MATCH',
          });
        }
      }

      // Ambiguous groups are deliberately left to the guest's normal selectors.
      if (matches.length === 1) {
        suggestions.push({
          groupId: group.groupId,
          optionIds: [matches[0].optionId],
          reasonCode: matches[0].reasonCode,
        });
      }
    }
  }

  const result: OrderAiResult = suggestions.length > 0
    ? {
        status: 'SUGGESTED',
        itemId: input.itemId,
        originalInstruction: input.customerInstruction,
        suggestions,
      }
    : {
        status: 'NO_SUGGESTION',
        itemId: input.itemId,
        originalInstruction: input.customerInstruction,
        suggestions: [],
      };

  return orderAiResultSchema.parse(result);
}
