import { z } from 'zod';
import {
  aiAgentResultSchema,
  aiInvocationMetadataSchema,
  type AiAgentId,
  type AiAgentResult,
} from './contracts.ts';
import { invokeAgent, type AgentInputSchema, type AiAgentAdapter } from './adapter.ts';
import { orderAiInputSchema, suggestOrderCustomization } from './order-agent.ts';
import { WaiterAssistantAdapter, waiterAssistantInputSchema } from './waiter-assistant-agent.ts';
import { TableAssistanceAdapter, tableAssistanceInputSchema } from './table-assistance-agent.ts';

export const CENTRAL_MANAGER_MAX_AGENT_CALLS = 3;
export const CENTRAL_MANAGER_MAX_CONCURRENCY = 2;
export const CENTRAL_MANAGER_TIMEOUT_MS = 1500;

const routeSchema = z.object({
  agentId: z.enum(['ORDER', 'WAITER_ASSISTANT', 'TABLE_ASSISTANCE']),
  input: z.unknown(),
}).strict();
export const centralManagerInputSchema = z.object({
  requestId: z.string().trim().min(1).max(100),
  requestedByActorId: z.string().trim().min(1).max(128),
  context: z.object({
    tenantId: z.string().min(1).max(128),
    outletId: z.string().min(1).max(128),
    contextVersion: z.number().int().positive().safe(),
    capturedAt: z.number().int().nonnegative().safe(),
  }).strict(),
  routes: z.array(routeSchema).min(1).max(CENTRAL_MANAGER_MAX_AGENT_CALLS),
}).strict().superRefine((input, context) => {
  const ids = new Set<string>();
  for (const [index, route] of input.routes.entries()) {
    if (ids.has(route.agentId)) context.addIssue({
      code: 'custom', path: ['routes', index, 'agentId'], message: 'An agent may be routed only once per request.',
    });
    ids.add(route.agentId);
  }
});

export type CentralManagerInput = z.infer<typeof centralManagerInputSchema>;

export interface AiInvocationAuditRecord {
  readonly requestId: string;
  readonly tenantId: string;
  readonly outletId: string;
  readonly requestedByActorId: string;
  readonly agentId: AiAgentId;
  readonly contextVersion: number;
  readonly outcome: AiAgentResult['status'];
  readonly proposalKind: string | null;
  readonly recordedAt: number;
}
export interface AiInvocationAuditSink {
  record(entry: AiInvocationAuditRecord): Promise<void>;
}

interface RegisteredAgent {
  readonly adapter: AiAgentAdapter;
  readonly inputSchema: AgentInputSchema<unknown>;
}
class OrderProposalAdapter implements AiAgentAdapter {
  async run(invocation: Parameters<AiAgentAdapter['run']>[0]): Promise<unknown> {
    const result = suggestOrderCustomization(invocation.input);
    const base = {
      requestId: invocation.requestId,
      agentId: 'ORDER' as const,
      contextVersion: invocation.context.contextVersion,
    };
    if (result.status === 'NO_SUGGESTION') return { ...base, status: 'NO_SUGGESTION' };
    return {
      ...base,
      status: 'SUGGESTED',
      proposal: {
        kind: 'ORDER_CUSTOMIZATION',
        summary: 'Review suggested existing customization options for menu item ' + result.itemId + '.',
        reasonCode: result.suggestions[0].reasonCode,
        evidence: result.suggestions.map(suggestion => 'Group ' + suggestion.groupId + ' -> option IDs ' + suggestion.optionIds.join(',') + ' (' + suggestion.reasonCode + ').'),
        targetId: result.itemId,
      },
    };
  }
}

export function createDefaultAgentRegistry(): ReadonlyMap<AiAgentId, RegisteredAgent> {
  return new Map<AiAgentId, RegisteredAgent>([
    ['ORDER', { adapter: new OrderProposalAdapter(), inputSchema: orderAiInputSchema }],
    ['WAITER_ASSISTANT', { adapter: new WaiterAssistantAdapter(), inputSchema: waiterAssistantInputSchema }],
    ['TABLE_ASSISTANCE', { adapter: new TableAssistanceAdapter(), inputSchema: tableAssistanceInputSchema }],
  ]);
}

function terminal(status: 'TIMED_OUT' | 'UNAVAILABLE', requestId: string, agentId: AiAgentId, contextVersion: number): AiAgentResult {
  return { status, requestId, agentId, contextVersion };
}

export class CentralAiManager {
  private readonly registry: ReadonlyMap<AiAgentId, RegisteredAgent>;
  private readonly audit: AiInvocationAuditSink;
  private readonly now: () => number;
  private readonly timeoutMs: number;

  constructor(audit: AiInvocationAuditSink, registry = createDefaultAgentRegistry(),
    now: () => number = () => Date.now(), timeoutMs = CENTRAL_MANAGER_TIMEOUT_MS) {
    if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 30000) throw new Error('AI timeout is invalid.');
    this.audit = audit; this.registry = registry; this.now = now; this.timeoutMs = timeoutMs;
  }

  async coordinate(value: unknown): Promise<readonly AiAgentResult[]> {
    const input = centralManagerInputSchema.parse(value);
    const results = new Array<AiAgentResult>(input.routes.length);
    let nextIndex = 0;
    const worker = async () => {
      while (true) {
        const index = nextIndex++;
        if (index >= input.routes.length) return;
        const route = input.routes[index];
        const metadata = {
          requestId: input.requestId + ':' + route.agentId,
          agentId: route.agentId,
          context: input.context,
        };
        const parsedMetadata = aiInvocationMetadataSchema.parse(metadata);
        const agent = this.registry.get(route.agentId);
        let result: AiAgentResult;
        if (!agent) {
          result = terminal('UNAVAILABLE', parsedMetadata.requestId, route.agentId, input.context.contextVersion);
        } else {
          let timer: ReturnType<typeof setTimeout> | undefined;
          const timed = new Promise<AiAgentResult>((resolve) => {
            timer = setTimeout(() => resolve(terminal('TIMED_OUT', parsedMetadata.requestId, route.agentId, input.context.contextVersion)), this.timeoutMs);
          });
          result = await Promise.race([
            invokeAgent(agent.adapter, { ...parsedMetadata, input: route.input }, agent.inputSchema),
            timed,
          ]);
          if (timer) clearTimeout(timer);
        }
        const proposalKind = result.status === 'SUGGESTED' ? result.proposal.kind : null;
        try {
          await this.audit.record({
            requestId: parsedMetadata.requestId,
            tenantId: input.context.tenantId,
            outletId: input.context.outletId,
            requestedByActorId: input.requestedByActorId,
            agentId: route.agentId,
            contextVersion: input.context.contextVersion,
            outcome: result.status,
            proposalKind,
            recordedAt: this.now(),
          });
          results[index] = aiAgentResultSchema.parse(result);
        } catch {
          results[index] = terminal('UNAVAILABLE', parsedMetadata.requestId, route.agentId, input.context.contextVersion);
        }
      }
    };
    await Promise.all(Array.from({ length: Math.min(CENTRAL_MANAGER_MAX_CONCURRENCY, input.routes.length) }, () => worker()));
    return Object.freeze(results);
  }
}
