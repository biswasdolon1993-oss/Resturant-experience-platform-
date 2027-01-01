import { randomUUID } from 'node:crypto';
import type { StaffContext } from '../shared-kernel/request-context.ts';
import { ApplicationError } from '../shared-kernel/errors.ts';

export type ServiceUnitType = 'TABLE';
export type ServiceUnitStatus = 'ACTIVE' | 'INACTIVE';
export type GuestSessionStatus = 'OPEN' | 'CLOSED';

export interface ServiceUnit {
  readonly serviceUnitId: string;
  readonly tenantId: string;
  readonly outletId: string;
  readonly unitType: ServiceUnitType;
  readonly displayName: string;
  readonly status: ServiceUnitStatus;
  readonly createdAt: Date;
  readonly updatedAt: Date;
}

export interface GuestServiceUnitSession {
  readonly serviceUnitSessionId: string;
  readonly serviceUnitId: string;
  readonly tenantId: string;
  readonly outletId: string;
  readonly status: GuestSessionStatus;
  readonly openedAt: Date;
  readonly closedAt: Date | null;
}

export interface CreateServiceUnitInput {
  readonly displayName: string;
}

export interface OpenGuestSessionInput {
  readonly serviceUnitId: string;
}

/**
 * Persistence boundary. Every method is tenant/outlet scoped.
 * openSession must atomically verify an ACTIVE TABLE and enforce one OPEN
 * session per service unit. closeSession must atomically transition only OPEN
 * sessions. A session row is not proof of QR authenticity or guest identity.
 */
export interface GuestSessionsRepository {
  createServiceUnit(input: {
    readonly tenantId: string;
    readonly outletId: string;
    readonly serviceUnitId: string;
    readonly unitType: ServiceUnitType;
    readonly displayName: string;
    readonly createdAt: Date;
  }): Promise<ServiceUnit>;
  listServiceUnits(tenantId: string, outletId: string): Promise<readonly ServiceUnit[]>;
  findServiceUnit(tenantId: string, outletId: string, serviceUnitId: string): Promise<ServiceUnit | null>;
  openSession(input: {
    readonly tenantId: string;
    readonly outletId: string;
    readonly serviceUnitId: string;
    readonly serviceUnitSessionId: string;
    readonly openedAt: Date;
  }): Promise<GuestServiceUnitSession | null>;
  findSession(tenantId: string, outletId: string, serviceUnitSessionId: string): Promise<GuestServiceUnitSession | null>;
  findOpenSession(tenantId: string, outletId: string, serviceUnitId: string): Promise<GuestServiceUnitSession | null>;
  closeSession(input: {
    readonly tenantId: string;
    readonly outletId: string;
    readonly serviceUnitId: string;
    readonly serviceUnitSessionId: string;
    readonly closedAt: Date;
  }): Promise<GuestServiceUnitSession | null>;
}

const NAME_MAX_LENGTH = 120;

function cleanName(value: unknown): string {
  if (typeof value !== 'string') {
    throw new ApplicationError('VALIDATION_FAILED', 'Table name must be a string.');
  }
  const name = value.trim();
  if (name.length < 1 || name.length > NAME_MAX_LENGTH) {
    throw new ApplicationError('VALIDATION_FAILED', 'Table name must contain between 1 and 120 characters.');
  }
  return name;
}

function requireIdentifier(value: unknown, field: string): string {
  if (typeof value !== 'string' || value.trim().length === 0 || value.trim().length > 200) {
    throw new ApplicationError('VALIDATION_FAILED', field + ' is invalid.');
  }
  return value.trim();
}

function requireTableManagement(context: StaffContext): void {
  if (
    context.actorType !== 'STAFF' ||
    (context.role !== 'manager' && context.role !== 'owner') ||
    !context.permissions.includes('table:manage')
  ) {
    throw new ApplicationError('FORBIDDEN', 'Table management permission is required.');
  }
}

function requireSessionRead(context: StaffContext): void {
  if (
    context.actorType !== 'STAFF' ||
    !context.permissions.includes('table:session:read')
  ) {
    throw new ApplicationError('FORBIDDEN', 'Table session read permission is required.');
  }
}

function requireSessionEnd(context: StaffContext): void {
  if (
    context.actorType !== 'STAFF' ||
    !context.permissions.includes('table:session:end')
  ) {
    throw new ApplicationError('FORBIDDEN', 'Ending a table session is not permitted.');
  }
}

function validDate(value: Date, field: string): Date {
  if (!(value instanceof Date) || !Number.isFinite(value.getTime())) {
    throw new ApplicationError('VALIDATION_FAILED', field + ' is invalid.');
  }
  return new Date(value.getTime());
}

/**
 * Service-unit registry and staff-controlled guest-session lifecycle.
 * Authentication/context trust is established by the transport boundary.
 * Guest QR initialization is deliberately a separate future boundary.
 */
export class GuestSessionsService {
  private readonly repository: GuestSessionsRepository;
  private readonly now: () => Date;

  constructor(repository: GuestSessionsRepository, now: () => Date = () => new Date()) {
    this.repository = repository;
    this.now = now;
  }

  async createTable(context: StaffContext, input: CreateServiceUnitInput): Promise<ServiceUnit> {
    requireTableManagement(context);
    const createdAt = validDate(this.now(), 'Creation time');
    return this.repository.createServiceUnit({
      tenantId: context.tenantId,
      outletId: context.outletId,
      serviceUnitId: randomUUID(),
      unitType: 'TABLE',
      displayName: cleanName(input?.displayName),
      createdAt,
    });
  }

  async listTables(context: StaffContext): Promise<readonly ServiceUnit[]> {
    requireSessionRead(context);
    return this.repository.listServiceUnits(context.tenantId, context.outletId);
  }

  async getTable(context: StaffContext, serviceUnitId: string): Promise<ServiceUnit> {
    requireSessionRead(context);
    const id = requireIdentifier(serviceUnitId, 'Table ID');
    const table = await this.repository.findServiceUnit(context.tenantId, context.outletId, id);
    if (!table) throw new ApplicationError('NOT_FOUND', 'Table not found.');
    return table;
  }

  async openSession(context: StaffContext, input: OpenGuestSessionInput): Promise<GuestServiceUnitSession> {
    requireTableManagement(context);
    const serviceUnitId = requireIdentifier(input?.serviceUnitId, 'Table ID');
    const openedAt = validDate(this.now(), 'Session opening time');
    const session = await this.repository.openSession({
      tenantId: context.tenantId,
      outletId: context.outletId,
      serviceUnitId,
      serviceUnitSessionId: randomUUID(),
      openedAt,
    });
    if (!session) {
      throw new ApplicationError('CONFLICT_STATE', 'The table is unavailable or already has an open session.');
    }
    return session;
  }

  async getSession(context: StaffContext, serviceUnitSessionId: string): Promise<GuestServiceUnitSession> {
    requireSessionRead(context);
    const id = requireIdentifier(serviceUnitSessionId, 'Guest session ID');
    const session = await this.repository.findSession(context.tenantId, context.outletId, id);
    if (!session) throw new ApplicationError('NOT_FOUND', 'Guest session not found.');
    return session;
  }

  async getOpenSession(context: StaffContext, serviceUnitId: string): Promise<GuestServiceUnitSession | null> {
    requireSessionRead(context);
    const id = requireIdentifier(serviceUnitId, 'Table ID');
    return this.repository.findOpenSession(context.tenantId, context.outletId, id);
  }

  async closeSession(context: StaffContext, serviceUnitId: string, serviceUnitSessionId: string): Promise<GuestServiceUnitSession> {
    requireSessionEnd(context);
    const unitId = requireIdentifier(serviceUnitId, 'Table ID');
    const sessionId = requireIdentifier(serviceUnitSessionId, 'Guest session ID');
    const closedAt = validDate(this.now(), 'Session closing time');
    const current = await this.repository.findSession(context.tenantId, context.outletId, sessionId);
    if (!current || current.serviceUnitId !== unitId) {
      throw new ApplicationError('NOT_FOUND', 'Guest session not found.');
    }
    if (current.status !== 'OPEN' || closedAt.getTime() < current.openedAt.getTime()) {
      throw new ApplicationError('CONFLICT_STATE', 'The guest session cannot be closed in its current state.');
    }
    const closed = await this.repository.closeSession({
      tenantId: context.tenantId,
      outletId: context.outletId,
      serviceUnitId: unitId,
      serviceUnitSessionId: sessionId,
      closedAt,
    });
    if (!closed) throw new ApplicationError('CONFLICT_STATE', 'The guest session changed. Refresh and try again.');
    return closed;
  }
}
