import { z } from 'zod';
import {
  aiAgentResultSchema,
  type AiAgentId,
  type AiAgentResult,
  type AiInvocationMetadata,
} from './contracts.ts';

export interface AgentInvocation<TInput> extends AiInvocationMetadata {
  readonly input: TInput;
}

export interface AiAgentAdapter {
  /** Returns untrusted adapter output; the runtime validates it before use. */
  run(invocation: AgentInvocation<unknown>): Promise<unknown>;
}

export interface AgentInputSchema<TInput> {
  parse(value: unknown): TInput;
}

function terminalResult(
  status: 'NO_SUGGESTION' | 'UNAVAILABLE' | 'REJECTED_INVALID' | 'TIMED_OUT',
  invocation: AiInvocationMetadata,
): AiAgentResult {
  return {
    status,
    requestId: invocation.requestId,
    agentId: invocation.agentId,
    contextVersion: invocation.context.contextVersion,
  };
}

/**
 * Validates input before crossing the adapter boundary and validates all
 * adapter output before returning it to application code.
 *
 * This function deliberately does not execute operational commands, persist
 * state, retry providers, or infer authorization. Callers must independently
 * validate proposals against current operational state and human permissions.
 */
export async function invokeAgent<TInput>(
  adapter: AiAgentAdapter,
  invocation: AgentInvocation<unknown>,
  inputSchema: AgentInputSchema<TInput>,
): Promise<AiAgentResult> {
  let metadata: AiInvocationMetadata;

  try {
    const parsedMetadata = aiAgentResultSchema.shape.agentId.parse(invocation.agentId);
    metadata = {
      requestId: invocation.requestId,
      agentId: parsedMetadata,
      context: invocation.context,
    };
    // Metadata validation is intentionally strict and independent of input DTOs.
    const { aiInvocationMetadataSchema } = await import('./contracts.ts');
    metadata = aiInvocationMetadataSchema.parse(metadata);
  } catch {
    return terminalResult('REJECTED_INVALID', {
      requestId: typeof invocation?.requestId === 'string' && invocation.requestId.length > 0
        ? invocation.requestId.slice(0, 128)
        : 'invalid-request',
      agentId: 'CENTRAL_MANAGER',
      context: { tenantId: 'invalid', outletId: 'invalid', contextVersion: 1, capturedAt: 0 },
    });
  }

  let input: TInput;
  try {
    input = inputSchema.parse(invocation.input);
  } catch {
    return terminalResult('REJECTED_INVALID', metadata);
  }

  try {
    const raw = await adapter.run({ ...metadata, input });
    const parsed = aiAgentResultSchema.safeParse(raw);
    if (!parsed.success) return terminalResult('REJECTED_INVALID', metadata);

    const result = parsed.data;
    if (
      result.requestId !== metadata.requestId ||
      result.agentId !== metadata.agentId ||
      result.contextVersion !== metadata.context.contextVersion
    ) {
      return terminalResult('REJECTED_INVALID', metadata);
    }
    return result;
  } catch {
    return terminalResult('UNAVAILABLE', metadata);
  }
}

/** Safe local-first adapter. It never invents operational recommendations. */
export class DeterministicNoSuggestionAdapter implements AiAgentAdapter {
  async run(invocation: AgentInvocation<unknown>): Promise<unknown> {
    return {
      status: 'NO_SUGGESTION',
      requestId: invocation.requestId,
      agentId: invocation.agentId,
      contextVersion: invocation.context.contextVersion,
    } satisfies AiAgentResult;
  }
}

/** Used when a tenant/manager has disabled the corresponding AI feature. */
export class DisabledAgentAdapter implements AiAgentAdapter {
  async run(invocation: AgentInvocation<unknown>): Promise<unknown> {
    return {
      status: 'UNAVAILABLE',
      requestId: invocation.requestId,
      agentId: invocation.agentId,
      contextVersion: invocation.context.contextVersion,
    } satisfies AiAgentResult;
  }
}
