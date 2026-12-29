import { randomUUID } from 'node:crypto';
import type { GuestContext, StaffContext } from '../shared-kernel/request-context.ts';
import { ApplicationError } from '../shared-kernel/errors.ts';

export const ASSISTANCE_TYPES = Object.freeze(['WAITER', 'WATER', 'BILL', 'GENERAL'] as const);
export type AssistanceType = (typeof ASSISTANCE_TYPES)[number];
export type AssistanceStatus = 'OPEN' | 'ACKNOWLEDGED' | 'RESOLVED';

export interface AssistanceRequest {
  readonly requestId: string;
  readonly tenantId: string;
  readonly outletId: string;
  readonly serviceUnitId: string;
  readonly serviceUnitSessionId: string;
  readonly requestType: AssistanceType;
  /** Preserved guest text; never interpreted as an instruction to the system. */
  readonly customerMessage: string;
  readonly status: AssistanceStatus;
  readonly createdAt: Date;
  readonly acknowledgedAt: Date | null;
  readonly acknowledgedByAccountId: string | null;
  readonly resolvedAt: Date | null;
  readonly resolvedByAccountId: string | null;
}
export interface CreateAssistanceInput {
  readonly requestType: AssistanceType;
  readonly customerMessage?: string;
}
export interface AssistanceRepository {
  createOrGetActive(input: {
    readonly requestId: string;
    readonly tenantId: string;
    readonly outletId: string;
    readonly serviceUnitId: string;
    readonly serviceUnitSessionId: string;
    readonly requestType: AssistanceType;
    readonly customerMessage: string;
    readonly createdAt: Date;
  }): Promise<AssistanceRequest>;
  findGuestRequest(input: {
    readonly tenantId: string; readonly outletId: string;
    readonly serviceUnitId: string; readonly serviceUnitSessionId: string; readonly requestId: string;
  }): Promise<AssistanceRequest | null>;
  findStaffRequest(input: {
    readonly tenantId: string; readonly outletId: string; readonly requestId: string;
  }): Promise<AssistanceRequest | null>;
  listOpen(input: {
    readonly tenantId: string; readonly outletId: string; readonly serviceUnitIds: readonly string[];
  }): Promise<readonly AssistanceRequest[]>;
  transition(input: {
    readonly tenantId: string; readonly outletId: string; readonly requestId: string;
    readonly expectedStatus: 'OPEN' | 'ACKNOWLEDGED';
    readonly nextStatus: 'ACKNOWLEDGED' | 'RESOLVED';
    readonly actorAccountId: string; readonly occurredAt: Date;
  }): Promise<AssistanceRequest | null>;
}

const MAX_MESSAGE = 1000;
function message(value: unknown): string {
  if (value === undefined) return '';
  if (typeof value !== 'string' || value.length > MAX_MESSAGE) {
    throw new ApplicationError('VALIDATION_FAILED', 'Assistance message must be 1000 characters or fewer.');
  }
  return value.trim();
}
function requireGuest(context: GuestContext, permission: 'assistance:create'): void {
  if (context.actorType !== 'GUEST' || context.role !== 'guest'
    || !context.permissions.includes(permission)) {
    throw new ApplicationError('FORBIDDEN', 'Guest assistance permission is required.');
  }
}
function requireStaff(context: StaffContext, permission: 'assistance:acknowledge' | 'assistance:resolve'): void {
  if (context.actorType !== 'STAFF' || !context.permissions.includes(permission)
    || !['waiter', 'manager', 'owner'].includes(context.role)) {
    throw new ApplicationError('FORBIDDEN', 'Staff assistance permission is required.');
  }
}
function validDate(value: Date): Date {
  if (!(value instanceof Date) || !Number.isFinite(value.getTime())) {
    throw new ApplicationError('VALIDATION_FAILED', 'Assistance timestamp is invalid.');
  }
  return new Date(value.getTime());
}
export type AssistanceScopeAuthorizer = (
  context: StaffContext, serviceUnitId: string,
) => Promise<boolean>;

/** Human-operated guest assistance. No AI component is required for any command. */
export class AssistanceService {
  private readonly repository: AssistanceRepository;
  private readonly now: () => Date;
  private readonly authorizeScope: AssistanceScopeAuthorizer;

  constructor(repository: AssistanceRepository, authorizeScope: AssistanceScopeAuthorizer,
    now: () => Date = () => new Date()) {
    this.repository = repository;
    this.authorizeScope = authorizeScope;
    this.now = now;
  }

  async create(context: GuestContext, input: CreateAssistanceInput): Promise<AssistanceRequest> {
    requireGuest(context, 'assistance:create');
    if (!input || typeof input !== 'object'
      || !ASSISTANCE_TYPES.includes(input.requestType)) {
      throw new ApplicationError('VALIDATION_FAILED', 'Assistance request type is invalid.');
    }
    return this.repository.createOrGetActive({
      requestId: randomUUID(), tenantId: context.tenantId, outletId: context.outletId,
      serviceUnitId: context.serviceUnitId, serviceUnitSessionId: context.serviceUnitSessionId,
      requestType: input.requestType, customerMessage: message(input.customerMessage),
      createdAt: validDate(this.now()),
    });
  }

  async getOwn(context: GuestContext, requestId: string): Promise<AssistanceRequest> {
    requireGuest(context, 'assistance:create');
    const id = typeof requestId === 'string' ? requestId.trim() : '';
    if (!id) throw new ApplicationError('VALIDATION_FAILED', 'Assistance request ID is required.');
    const request = await this.repository.findGuestRequest({
      tenantId: context.tenantId, outletId: context.outletId,
      serviceUnitId: context.serviceUnitId, serviceUnitSessionId: context.serviceUnitSessionId,
      requestId: id,
    });
    if (!request) throw new ApplicationError('NOT_FOUND', 'Assistance request not found.');
    return request;
  }

  async listOpen(context: StaffContext, serviceUnitIds: readonly string[]): Promise<readonly AssistanceRequest[]> {
    requireStaff(context, 'assistance:acknowledge');
    if (!Array.isArray(serviceUnitIds) || serviceUnitIds.length > 500
      || !serviceUnitIds.every((id) => typeof id === 'string' && id.trim().length > 0)) {
      throw new ApplicationError('VALIDATION_FAILED', 'Assistance queue scope is invalid.');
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

  async getForStaff(context: StaffContext, requestId: string): Promise<AssistanceRequest> {
    requireStaff(context, 'assistance:acknowledge');
    return this.findStaffScoped(context, requestId);
  }

  async acknowledge(context: StaffContext, requestId: string): Promise<AssistanceRequest> {
    requireStaff(context, 'assistance:acknowledge');
    return this.change(context, requestId, 'OPEN', 'ACKNOWLEDGED');
  }

  async resolve(context: StaffContext, requestId: string): Promise<AssistanceRequest> {
    requireStaff(context, 'assistance:resolve');
    const current = await this.findStaffScoped(context, requestId);
    if (current.status === 'RESOLVED') return current;
    const result = await this.repository.transition({
      tenantId: context.tenantId, outletId: context.outletId, requestId: current.requestId,
      expectedStatus: current.status, nextStatus: 'RESOLVED',
      actorAccountId: context.accountId, occurredAt: validDate(this.now()),
    });
    if (result) return result;
    const refreshed = await this.findStaffScoped(context, requestId);
    if (refreshed.status === 'RESOLVED') return refreshed;
    throw new ApplicationError('CONFLICT_STATE', 'Assistance request changed; refresh before retrying.');
  }

  private async change(context: StaffContext, requestId: string,
    expectedStatus: 'OPEN', nextStatus: 'ACKNOWLEDGED'): Promise<AssistanceRequest> {
    const current = await this.findStaffScoped(context, requestId);
    if (current.status === nextStatus) return current;
    if (current.status !== expectedStatus) {
      throw new ApplicationError('CONFLICT_STATE', 'Only an open assistance request can be acknowledged.');
    }
    const result = await this.repository.transition({
      tenantId: context.tenantId, outletId: context.outletId, requestId: current.requestId,
      expectedStatus, nextStatus, actorAccountId: context.accountId, occurredAt: validDate(this.now()),
    });
    if (result) return result;
    const refreshed = await this.findStaffScoped(context, requestId);
    if (refreshed.status === nextStatus) return refreshed;
    throw new ApplicationError('CONFLICT_STATE', 'Assistance request changed; refresh before retrying.');
  }

  private async findStaffScoped(context: StaffContext, requestId: string): Promise<AssistanceRequest> {
    const id = typeof requestId === 'string' ? requestId.trim() : '';
    if (!id) throw new ApplicationError('VALIDATION_FAILED', 'Assistance request ID is required.');
    const request = await this.repository.findStaffRequest({
      tenantId: context.tenantId, outletId: context.outletId, requestId: id,
    });
    if (!request || !(await this.authorizeScope(context, request.serviceUnitId))) {
      throw new ApplicationError('NOT_FOUND', 'Assistance request not found.');
    }
    return request;
  }
}
