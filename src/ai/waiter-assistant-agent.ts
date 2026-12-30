import { z } from 'zod';
import type { AgentInvocation, AiAgentAdapter } from './adapter.ts';
import type { AiAgentResult } from './contracts.ts';

export const waiterAssistantInputSchema = z.object({
  assignedServiceUnitIds: z.array(z.string().trim().min(1).max(128)).min(1).max(500),
  tasks: z.array(z.object({
    taskId: z.string().trim().min(1).max(128),
    serviceUnitId: z.string().trim().min(1).max(128),
    taskType: z.enum(['ASSISTANCE', 'BILL']),
    status: z.enum(['OPEN', 'CONFIRMED']),
    ageMinutes: z.number().int().min(0).max(10080),
  }).strict()).max(1000),
  tableSignals: z.array(z.object({
    serviceUnitId: z.string().trim().min(1).max(128),
    displayName: z.string().trim().min(1).max(80),
    openAssistanceCount: z.number().int().min(0).max(1000),
    openTaskCount: z.number().int().min(0).max(1000),
    pendingOrderCount: z.number().int().min(0).max(1000),
  }).strict()).max(500),
}).strict().superRefine((input, context) => {
  const assigned = new Set(input.assignedServiceUnitIds);
  if (assigned.size !== input.assignedServiceUnitIds.length) {
    context.addIssue({ code: 'custom', path: ['assignedServiceUnitIds'], message: 'Assigned service-unit IDs must be unique.' });
  }
  const taskIds = new Set<string>();
  for (const [index, task] of input.tasks.entries()) {
    if (!assigned.has(task.serviceUnitId)) context.addIssue({
      code: 'custom', path: ['tasks', index, 'serviceUnitId'], message: 'Task is outside the supplied waiter scope.',
    });
    if (taskIds.has(task.taskId)) context.addIssue({
      code: 'custom', path: ['tasks', index, 'taskId'], message: 'Task IDs must be unique.',
    });
    taskIds.add(task.taskId);
  }
  const signalIds = new Set<string>();
  for (const [index, signal] of input.tableSignals.entries()) {
    if (!assigned.has(signal.serviceUnitId) || signalIds.has(signal.serviceUnitId)) context.addIssue({
      code: 'custom', path: ['tableSignals', index, 'serviceUnitId'], message: 'Table signal is duplicate or outside waiter scope.',
    });
    signalIds.add(signal.serviceUnitId);
  }
});

export type WaiterAssistantInput = z.infer<typeof waiterAssistantInputSchema>;

export function suggestWaiterAction(value: unknown): AiAgentResult['proposal'] | null {
  const input = waiterAssistantInputSchema.parse(value);
  const tasks = input.tasks
    .filter((task) => task.status === 'OPEN')
    .sort((a, b) => {
      const priority = (type: 'ASSISTANCE' | 'BILL') => type === 'ASSISTANCE' ? 0 : 1;
      return priority(a.taskType) - priority(b.taskType) || b.ageMinutes - a.ageMinutes || a.taskId.localeCompare(b.taskId);
    });
  const task = tasks[0];
  if (task) {
    const signal = input.tableSignals.find((item) => item.serviceUnitId === task.serviceUnitId);
    return {
      kind: 'WAITER_TASK',
      summary: 'Review the ' + task.taskType.toLowerCase() + ' task' + (signal ? ' for ' + signal.displayName : '') + '.',
      reasonCode: task.taskType === 'ASSISTANCE' ? 'OPEN_ASSISTANCE_TASK' : 'OPEN_BILL_TASK',
      evidence: ['Task is open.', 'Task age: ' + task.ageMinutes + ' minutes.'],
      targetId: task.taskId,
    };
  }
  const focus = input.tableSignals
    .filter((signal) => signal.openAssistanceCount > 0 || signal.pendingOrderCount > 0)
    .sort((a, b) => b.openAssistanceCount - a.openAssistanceCount || b.pendingOrderCount - a.pendingOrderCount || a.serviceUnitId.localeCompare(b.serviceUnitId))[0];
  if (!focus) return null;
  return {
    kind: 'TABLE_FOCUS',
    summary: 'Review ' + focus.displayName + ' for pending guest assistance or order activity.',
    reasonCode: focus.openAssistanceCount > 0 ? 'GUEST_ASSISTANCE_PENDING' : 'ORDER_ACTIVITY_PENDING',
    evidence: [
      'Open assistance requests: ' + focus.openAssistanceCount + '.',
      'Pending orders: ' + focus.pendingOrderCount + '.',
    ],
    targetId: focus.serviceUnitId,
  };
}

export class WaiterAssistantAdapter implements AiAgentAdapter {
  async run(invocation: AgentInvocation<unknown>): Promise<unknown> {
    const proposal = suggestWaiterAction(invocation.input);
    const base = {
      requestId: invocation.requestId,
      agentId: 'WAITER_ASSISTANT' as const,
      contextVersion: invocation.context.contextVersion,
    };
    return proposal ? { ...base, status: 'SUGGESTED', proposal } : { ...base, status: 'NO_SUGGESTION' };
  }
}
