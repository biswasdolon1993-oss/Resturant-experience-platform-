import { z } from 'zod';
import type { AgentInvocation, AiAgentAdapter } from './adapter.ts';

export const tableAssistanceInputSchema = z.object({
  requestId: z.string().trim().min(1).max(128),
  requestType: z.enum(['WAITER', 'WATER', 'BILL', 'GENERAL']),
  customerMessage: z.string().max(1000),
}).strict();

export type TableAssistanceInput = z.infer<typeof tableAssistanceInputSchema>;

const SENSITIVE_TERMS = /\\b(allerg(?:y|ic)|chok(?:e|ing)|injur(?:y|ed)|unsafe|harass(?:ment|ed)?|threat(?:en)?|discriminat(?:ion|ed)|fraud|scam)\\b/iu;
const CATEGORY_TERMS = {
  WAITER: /\\b(waiter|server|staff member)\\b/iu,
  WATER: /\\b(water|drinking water)\\b/iu,
  BILL: /\\b(bill|check|invoice)\\b/iu,
} as const;

function classifyRequest(input: TableAssistanceInput): TableAssistanceInput['requestType'] {
  const matches = (Object.entries(CATEGORY_TERMS) as Array<[keyof typeof CATEGORY_TERMS, RegExp]>)
    .filter(([, pattern]) => pattern.test(input.customerMessage))
    .map(([category]) => category);
  return matches.length === 1 ? matches[0] : input.requestType;
}

export function suggestTableAssistance(value: unknown) {
  const input = tableAssistanceInputSchema.parse(value);
  if (SENSITIVE_TERMS.test(input.customerMessage)) {
    return {
      kind: 'ASSISTANCE_CLASSIFICATION' as const,
      summary: 'Route this request to an authorized human manager for review.',
      reasonCode: 'HUMAN_REVIEW_REQUIRED',
      evidence: ['The message contains a term requiring human assessment.'],
      targetId: input.requestId,
    };
  }
  const category = classifyRequest(input);
  const responseByType = {
    WAITER: ['WAITER_REQUEST', 'Acknowledge the request and notify the assigned waiter.'],
    WATER: ['WATER_REQUEST', 'Acknowledge the water request and route it to service staff.'],
    BILL: ['BILL_REQUEST', 'Acknowledge the bill request and route it to authorized staff.'],
    GENERAL: ['GENERAL_REQUEST', 'Acknowledge the request and route it to service staff.'],
  } as const;
  const [reasonCode, summary] = responseByType[category];
  return {
    kind: 'ASSISTANCE_CLASSIFICATION' as const,
    summary,
    reasonCode,
    evidence: ['Suggested category: ' + category + '.', 'Classification is advisory and does not create or change a request.'],
    targetId: input.requestId,
  };
}

export class TableAssistanceAdapter implements AiAgentAdapter {
  async run(invocation: AgentInvocation<unknown>): Promise<unknown> {
    const proposal = suggestTableAssistance(invocation.input);
    return {
      status: 'SUGGESTED',
      requestId: invocation.requestId,
      agentId: 'TABLE_ASSISTANCE',
      contextVersion: invocation.context.contextVersion,
      proposal,
    };
  }
}
