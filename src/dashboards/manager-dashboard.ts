import type { StaffContext } from '../shared-kernel/request-context.ts';
import { ApplicationError } from '../shared-kernel/errors.ts';

export interface ManagerDashboardSnapshot {
  readonly capturedAt: Date;
  readonly floor: {
    readonly activeGuestSessions: number;
    readonly configuredTables: number;
  };
  readonly orders: {
    readonly activeSessionOrders: number;
    readonly submittedLines: number;
    readonly preparingLines: number;
    readonly readyLines: number;
    readonly servedLines: number;
  };
  readonly assistance: { readonly open: number; readonly acknowledged: number };
  readonly waiterTasks: { readonly open: number; readonly confirmed: number };
}
export interface ManagerDashboardReadRepository {
  readSnapshot(input: { tenantId: string; outletId: string; capturedAt: Date }): Promise<ManagerDashboardSnapshot>;
}
export class ManagerDashboardService {
  private readonly repository: ManagerDashboardReadRepository;
  private readonly now: () => Date;
  constructor(repository: ManagerDashboardReadRepository, now: () => Date = () => new Date()) {
    this.repository = repository; this.now = now;
  }
  async read(context: StaffContext): Promise<ManagerDashboardSnapshot> {
    if (context?.actorType !== 'STAFF' || !['manager', 'owner'].includes(context.role)
      || !context.permissions.includes('dashboard:read')) {
      throw new ApplicationError('FORBIDDEN', 'Manager dashboard access is required.');
    }
    const capturedAt = this.now();
    if (!(capturedAt instanceof Date) || !Number.isFinite(capturedAt.getTime())) {
      throw new ApplicationError('INTERNAL', 'Dashboard capture time is invalid.');
    }
    return this.repository.readSnapshot({
      tenantId: context.tenantId, outletId: context.outletId, capturedAt: new Date(capturedAt),
    });
  }
}
