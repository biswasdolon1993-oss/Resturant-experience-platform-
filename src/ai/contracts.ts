import { z } from 'zod';

/**
 * AI components are proposal generators, not request principals.
 * Entertainment is intentionally absent until its future feature is approved.
 */
export const AI_AGENT_IDS = [
  'CENTRAL_MANAGER',
  'ORDER',
  'WAITER_ASSISTANT',
  'TABLE_ASSISTANCE',
] as const;

export const aiAgentIdSchema = z.enum(AI_AGENT_IDS);
export type AiAgentId = z.infer<typeof aiAgentIdSchema>;

export const aiInvocationContextSchema = z.object({
  tenantId: z.string().min(1).max(128),
  outletId: z.string().min(1).max(128),
  contextVersion: z.number().int().positive().safe(),
  capturedAt: z.number().int().nonnegative().safe(),
}).strict();

export type AiInvocationContext = z.infer<typeof aiInvocationContextSchema>;

export const aiInvocationMetadataSchema = z.object({
  requestId: z.string().min(1).max(128),
  agentId: aiAgentIdSchema,
  context: aiInvocationContextSchema,
}).strict();

export type AiInvocationMetadata = z.infer<typeof aiInvocationMetadataSchema>;

export const aiProposalSchema = z.object({
  kind: z.enum([
    'ROUTE_AGENT',
    'ORDER_CUSTOMIZATION',
    'WAITER_TASK',
    'TABLE_FOCUS',
    'ASSISTANCE_CLASSIFICATION',
  ]),
  summary: z.string().trim().min(1).max(500),
  reasonCode: z.string().regex(/^[A-Z][A-Z0-9_]{1,63}$/),
  evidence: z.array(z.string().trim().min(1).max(200)).max(8),
  targetId: z.string().min(1).max(128).optional(),
}).strict();

export type AiProposal = z.infer<typeof aiProposalSchema>;

export const aiAgentResultSchema = z.discriminatedUnion('status', [
  z.object({
    status: z.literal('SUGGESTED'),
    requestId: z.string().min(1).max(128),
    agentId: aiAgentIdSchema,
    contextVersion: z.number().int().positive().safe(),
    proposal: aiProposalSchema,
  }).strict(),
  z.object({
    status: z.enum(['NO_SUGGESTION', 'UNAVAILABLE', 'REJECTED_INVALID', 'TIMED_OUT']),
    requestId: z.string().min(1).max(128),
    agentId: aiAgentIdSchema,
    contextVersion: z.number().int().positive().safe(),
  }).strict(),
]);

export type AiAgentResult = z.infer<typeof aiAgentResultSchema>;

/**
 * Build a strict, agent-specific input schema at the call site.
 * Unknown fields are rejected so unreviewed data cannot silently cross the
 * AI boundary. The caller owns the domain DTO and its field-level limits.
 */
export function defineAgentInputSchema<T extends z.ZodType>(schema: T): T {
  return schema;
}

/** Common metadata is validated independently from each agent's domain DTO. */
export function parseAiInvocationMetadata(value: unknown): AiInvocationMetadata {
  return aiInvocationMetadataSchema.parse(value);
}
