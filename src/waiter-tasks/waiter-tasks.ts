import type { StaffContext } from '../shared-kernel/request-context.ts';
import { ApplicationError } from '../shared-kernel/errors.ts';

export type WaiterTaskType = 'ASSISTANCE' | 'BILL';
export type WaiterTaskStatus = 'OPEN' | 'CONFIRMED' | 'DONE' | 'CANCELLED';
export interface WaiterTask {
  readonly taskId: string;
  readonly tenantId: string;
  readonly outletId: string;
  readonly serviceUnitId: string;
  readonly serviceUnitSessionId: string;
  readonly sourceType: 'ASSISTANCE_REQUEST';
  readonly sourceId: string;
  readonly taskType: WaiterTaskType;
  readonly status: WaiterTaskStatus;
  readonly createdAt: Date;
  readonly confirmedAt: Date | null;
  readonly confirmedByAccountId: string | null;
  readonly completedAt: Date | null;
  readonly completedByAccountId: string | null;
}
export interface WaiterTaskRepository {
  listOpen(input: {
    readonly tenantId: string; readonly outletId: string;
    readonly serviceUnitIds: readonly string[];
  }): Promise<readonly WaiterTask[]>;
  find(input: {
    readonly tenantId: string; readonly outletId: string; readonly taskId: string;
  }): Promise<WaiterTask | null>;
  transition(input: {
    readonly tenantId: string; readonly outletId: string; readonly taskId: string;
    readonly expectedStatus: 'OPEN' | 'CONFIRMED';
    readonly nextStatus: 'CONFIRMED' | 'DONE';
    readonly actorAccountId: string; readonly occurredAt: Date;
  }): Promise<WaiterTask | null>;
}
export type WaiterTaskScopeAuthorizer = (
  context: StaffContext, serviceUnitId: string,
) => Promise<boolean>;
function requireTaskPermission(context: StaffContext, permission: 'task:read' | 'task:confirm' | 'task:complete'): void {
  if (context.actorType !== 'STAFF' || !context.permissions.includes(permission)
    || !['waiter', 'manager', 'owner'].includes(context.role)) {
    throw new ApplicationError('FORBIDDEN', 'Waiter task permission is required.');
  }
}
function validDate(value: Date): Date {
  if (!(value instanceof Date) || !Number.isFinite(value.getTime())) {
    throw new ApplicationError('VALIDATION_FAILED', 'Waiter task timestamp is invalid.');
  }
  return new Date(value.getTime());
}

/** Operational tasks exist independently of AI. Only staff can take or complete them. */
export class WaiterTaskService {
  private readonly repository: WaiterTaskRepository;
  private readonly authorizeScope: WaiterTaskScopeAuthorizer;
  private readonly now: () => Date;
  constructor(repository: WaiterTaskRepository, authorizeScope: WaiterTaskScopeAuthorizer,
    now: () => Date = () => new Date()) {
    this.repository = repository; this.authorizeScope = authorizeScope; this.now = now;
  }

  async listOpen(context: StaffContext, serviceUnitIds: readonly string[]): Promise<readonly WaiterTask[]> {
    requireTaskPermission(context, 'task:read');
    if (!Array.isArray(serviceUnitIds) || serviceUnitIds.length > 500
      || !serviceUnitIds.every((id) => typeof id === 'string' && id.trim().length > 0)) {
      throw new ApplicationError('VALIDATION_FAILED', 'Waiter task scope is invalid.');
    }
    const allowed: string[] = [];
    for (const id of [...new Set(serviceUnitIds)]) {
      if (await this.authorizeScope(context, id)) allowed.push(id);
    }
    if (allowed.length === 0) return Object.freeze([]);
    return this.repository.listOpen({
      tenantId: context.tenantId, outletId: context.outletId, serviceUnitIds: Object.freeze(allowed),
    });
  }

  async confirm(context: StaffContext, taskId: string): Promise<WaiterTask> {
    requireTaskPermission(context, 'task:confirm');
    return this.transition(context, taskId, 'OPEN', 'CONFIRMED');
  }

  async complete(context: StaffContext, taskId: string): Promise<WaiterTask> {
    requireTaskPermission(context, 'task:complete');
    return this.transition(context, taskId, 'CONFIRMED', 'DONE');
  }

  private async transition(context: StaffContext, taskId: string,
    expectedStatus: 'OPEN' | 'CONFIRMED', nextStatus: 'CONFIRMED' | 'DONE'): Promise<WaiterTask> {
    const id = typeof taskId === 'string' ? taskId.trim() : '';
    if (!id) throw new ApplicationError('VALIDATION_FAILED', 'Waiter task ID is required.');
    const current = await this.repository.find({
      tenantId: context.tenantId, outletId: context.outletId, taskId: id,
    });
    if (!current || !(await this.authorizeScope(context, current.serviceUnitId))) {
      throw new ApplicationError('NOT_FOUND', 'Waiter task not found.');
    }
    if (current.status === nextStatus) return current;
    if (current.status !== expectedStatus) {
      throw new ApplicationError('CONFLICT_STATE', 'Waiter task is not in the required state.');
    }
    const result = await this.repository.transition({
      tenantId: context.tenantId, outletId: context.outletId, taskId: id,
      expectedStatus, nextStatus, actorAccountId: context.accountId, occurredAt: validDate(this.now()),
    });
    if (result) return result;
    const refreshed = await this.repository.find({
      tenantId: context.tenantId, outletId: context.outletId, taskId: id,
    });
    if (refreshed && refreshed.status === nextStatus
      && await this.authorizeScope(context, refreshed.serviceUnitId)) return refreshed;
    throw new ApplicationError('CONFLICT_STATE', 'Waiter task changed; refresh before retrying.');
  }
}
