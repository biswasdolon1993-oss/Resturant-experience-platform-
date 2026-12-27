import type {
  PlatformOperatorContext,
  StaffContext,
} from '../shared-kernel/request-context.ts';
import { ApplicationError } from '../shared-kernel/errors.ts';

export type TenantStatus = 'ACTIVE' | 'SUSPENDED' | 'DISABLED';
export type OutletStatus = 'ACTIVE' | 'SUSPENDED' | 'CLOSED';

export interface Tenant {
  readonly tenantId: string;
  readonly displayName: string;
  readonly status: TenantStatus;
  readonly createdAt: Date;
  readonly updatedAt: Date;
}

export interface Outlet {
  readonly tenantId: string;
  readonly outletId: string;
  readonly displayName: string;
  readonly status: OutletStatus;
  readonly createdAt: Date;
  readonly updatedAt: Date;
}

export interface CreateTenantInput { readonly displayName: string; }
export interface CreateOutletInput { readonly displayName: string; }
export interface UpdateTenantInput { readonly displayName?: string; }
export interface UpdateOutletInput {
  readonly displayName?: string;
  readonly status?: OutletStatus;
}

/** Persistence boundary. Implementations must apply the supplied tenant scope in every query. */
export interface TenancyRepository {
  createTenant(input: { readonly displayName: string }): Promise<Tenant>;
  findTenant(tenantId: string): Promise<Tenant | null>;
  updateTenant(tenantId: string, input: UpdateTenantInput): Promise<Tenant | null>;
  createOutlet(input: { readonly tenantId: string; readonly displayName: string }): Promise<Outlet>;
  findOutlet(tenantId: string, outletId: string): Promise<Outlet | null>;
  listOutlets(tenantId: string): Promise<readonly Outlet[]>;
  updateOutlet(tenantId: string, outletId: string, input: UpdateOutletInput): Promise<Outlet | null>;
}

const NAME_MAX_LENGTH = 200;

function normalizeName(value: unknown, field: string): string {
  if (typeof value !== 'string') {
    throw new ApplicationError('VALIDATION_FAILED', `${field} must be a string.`);
  }
  const normalized = value.trim();
  if (normalized.length === 0 || normalized.length > NAME_MAX_LENGTH) {
    throw new ApplicationError(
      'VALIDATION_FAILED',
      `${field} must contain between 1 and ${NAME_MAX_LENGTH} characters.`,
    );
  }
  return normalized;
}

function requirePlatformProvisioning(context: PlatformOperatorContext): void {
  if (
    context.actorType !== 'PLATFORM_OPERATOR' ||
    context.role !== 'platform_operator' ||
    !context.permissions.includes('tenant:provision')
  ) {
    throw new ApplicationError('FORBIDDEN', 'Tenant provisioning is not permitted.');
  }
}

function requireOwnerSettings(context: StaffContext): void {
  if (
    context.actorType !== 'STAFF' ||
    context.role !== 'owner' ||
    !context.permissions.includes('restaurant:settings:write')
  ) {
    throw new ApplicationError('FORBIDDEN', 'Owner settings access is required.');
  }
}

function validateOutletTransition(current: OutletStatus, next: OutletStatus): void {
  const allowed: Readonly<Record<OutletStatus, readonly OutletStatus[]>> = {
    ACTIVE: ['ACTIVE', 'SUSPENDED', 'CLOSED'],
    SUSPENDED: ['SUSPENDED', 'ACTIVE', 'CLOSED'],
    CLOSED: ['CLOSED'],
  };
  if (!allowed[current].includes(next)) {
    throw new ApplicationError('CONFLICT_STATE', 'The outlet status transition is not allowed.');
  }
}

/** Tenant and outlet application services. Authentication/context trust is established by transport. */
export class TenancyService {
  private readonly repository: TenancyRepository;

  constructor(repository: TenancyRepository) {
    this.repository = repository;
  }

  /** Only the platform provisioning workflow can create a tenant. */
  async createTenant(context: PlatformOperatorContext, input: CreateTenantInput): Promise<Tenant> {
    requirePlatformProvisioning(context);
    return this.repository.createTenant({
      displayName: normalizeName(input?.displayName, 'Business name'),
    });
  }

  async getTenant(context: StaffContext): Promise<Tenant> {
    const tenant = await this.repository.findTenant(context.tenantId);
    if (!tenant) throw new ApplicationError('NOT_FOUND', 'Business not found.');
    return tenant;
  }

  async updateTenant(context: StaffContext, input: UpdateTenantInput): Promise<Tenant> {
    requireOwnerSettings(context);
    const current = await this.repository.findTenant(context.tenantId);
    if (!current) throw new ApplicationError('NOT_FOUND', 'Business not found.');
    const update: UpdateTenantInput = {
      ...(input.displayName === undefined
        ? {}
        : { displayName: normalizeName(input.displayName, 'Business name') }),
    };
    const updated = await this.repository.updateTenant(context.tenantId, update);
    if (!updated) throw new ApplicationError('NOT_FOUND', 'Business not found.');
    return updated;
  }

  async createOutlet(context: StaffContext, input: CreateOutletInput): Promise<Outlet> {
    requireOwnerSettings(context);
    return this.repository.createOutlet({
      tenantId: context.tenantId,
      displayName: normalizeName(input?.displayName, 'Outlet name'),
    });
  }

  async listOutlets(context: StaffContext): Promise<readonly Outlet[]> {
    return this.repository.listOutlets(context.tenantId);
  }

  async getOutlet(context: StaffContext, outletId: string): Promise<Outlet> {
    if (typeof outletId !== 'string' || outletId.trim().length === 0) {
      throw new ApplicationError('VALIDATION_FAILED', 'Outlet ID is required.');
    }
    const outlet = await this.repository.findOutlet(context.tenantId, outletId);
    if (!outlet) throw new ApplicationError('NOT_FOUND', 'Outlet not found.');
    return outlet;
  }

  async updateOutlet(context: StaffContext, outletId: string, input: UpdateOutletInput): Promise<Outlet> {
    requireOwnerSettings(context);
    const current = await this.repository.findOutlet(context.tenantId, outletId);
    if (!current) throw new ApplicationError('NOT_FOUND', 'Outlet not found.');
    const update: UpdateOutletInput = {
      ...(input.displayName === undefined
        ? {}
        : { displayName: normalizeName(input.displayName, 'Outlet name') }),
      ...(input.status === undefined ? {} : { status: input.status }),
    };
    if (update.status !== undefined) validateOutletTransition(current.status, update.status);
    const updated = await this.repository.updateOutlet(context.tenantId, outletId, update);
    if (!updated) throw new ApplicationError('NOT_FOUND', 'Outlet not found.');
    return updated;
  }
}
