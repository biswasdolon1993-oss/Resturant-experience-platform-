import type { StaffContext } from '../shared-kernel/request-context.ts';
import { ApplicationError } from '../shared-kernel/errors.ts';

export interface FloorSection {
  readonly sectionId: string;
  readonly name: string;
  readonly sortOrder: number;
  readonly active: boolean;
}
export interface FloorArea {
  readonly areaId: string;
  readonly sectionId: string;
  readonly name: string;
  readonly levelName: string;
  readonly sortOrder: number;
  readonly active: boolean;
}
export interface FloorTablePosition {
  readonly serviceUnitId: string;
  readonly areaId: string;
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
  readonly rotationDegrees: 0 | 90 | 180 | 270;
  readonly sortOrder: number;
}
export interface FloorSectionWaiterAssignment {
  readonly sectionId: string;
  readonly waiterAccountId: string;
}
export interface FloorLayout {
  readonly layoutVersion: number;
  readonly assignmentVersion: number;
  readonly sections: readonly FloorSection[];
  readonly areas: readonly FloorArea[];
  readonly tables: readonly FloorTablePosition[];
  readonly assignments: readonly FloorSectionWaiterAssignment[];
}
export interface FloorRepository {
  readLayout(input: { tenantId: string; outletId: string; sectionIds: readonly string[] | null }): Promise<FloorLayout>;
  readAssignedLayout(input: { tenantId: string; outletId: string; waiterAccountId: string }): Promise<FloorLayout>;
  saveLayout(input: {
    tenantId: string; outletId: string; actorAccountId: string; expectedLayoutVersion: number;
    sections: readonly FloorSection[]; areas: readonly FloorArea[]; tables: readonly FloorTablePosition[];
    changedAt: Date;
  }): Promise<FloorLayout | null>;
  replaceSectionWaiters(input: {
    tenantId: string; outletId: string; sectionId: string; actorAccountId: string;
    expectedAssignmentVersion: number; waiterAccountIds: readonly string[]; changedAt: Date;
  }): Promise<number | null>;
  canAccessServiceUnit(input: {
    tenantId: string; outletId: string; waiterAccountId: string; serviceUnitId: string;
  }): Promise<boolean>;
  canAccessServiceUnitInTransaction(input: {
    tenantId: string; outletId: string; waiterAccountId: string; serviceUnitId: string;
  }, transaction: unknown): Promise<boolean>;
}
const MAX_SECTIONS = 100;
const MAX_AREAS = 300;
const MAX_TABLES = 1000;
function identifier(value: unknown, field: string): string {
  if (typeof value !== 'string' || !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(value)) {
    throw new ApplicationError('VALIDATION_FAILED', field + ' is invalid.');
  }
  return value.toLowerCase();
}
function safeVersion(value: unknown, field: string): number {
  if (!Number.isSafeInteger(value) || (value as number) < 1) {
    throw new ApplicationError('VALIDATION_FAILED', field + ' must be a positive safe integer.');
  }
  return value as number;
}
function cleanName(value: unknown, field: string): string {
  if (typeof value !== 'string' || value.trim().length < 1 || value.trim().length > 120) {
    throw new ApplicationError('VALIDATION_FAILED', field + ' must contain 1 to 120 characters.');
  }
  return value.trim();
}
function validTimestamp(value: Date): Date {
  if (!(value instanceof Date) || !Number.isFinite(value.getTime())) {
    throw new ApplicationError('INTERNAL', 'Floor operation timestamp is invalid.');
  }
  return new Date(value.getTime());
}
function requireStaff(context: StaffContext, permission: 'floor:read:assigned' | 'floor:read:all' | 'floor:layout:write' | 'floor:assignment:write'): void {
  if (context?.actorType !== 'STAFF' || !context.permissions.includes(permission)
    || !['waiter', 'manager', 'owner'].includes(context.role)) {
    throw new ApplicationError('FORBIDDEN', 'Floor permission is required.');
  }
}
function requireManager(context: StaffContext, permission: 'floor:layout:write' | 'floor:assignment:write'): void {
  if (context?.actorType !== 'STAFF' || !['manager', 'owner'].includes(context.role)
    || !context.permissions.includes(permission)) {
    throw new ApplicationError('FORBIDDEN', 'Manager floor authority is required.');
  }
}
function validateLayout(sections: readonly FloorSection[], areas: readonly FloorArea[], tables: readonly FloorTablePosition[]): void {
  if (!Array.isArray(sections) || sections.length > MAX_SECTIONS
    || !Array.isArray(areas) || areas.length > MAX_AREAS
    || !Array.isArray(tables) || tables.length > MAX_TABLES) {
    throw new ApplicationError('VALIDATION_FAILED', 'Floor layout exceeds supported limits.');
  }
  const sectionIds = new Set<string>();
  const activeSectionNames = new Set<string>();
  for (const section of sections) {
    const id = identifier(section?.sectionId, 'Section ID');
    if (sectionIds.has(id)) throw new ApplicationError('VALIDATION_FAILED', 'Duplicate floor section.');
    sectionIds.add(id);
    const sectionName = cleanName(section.name, 'Section name');
    if (section.active) {
      const normalized = sectionName.toLowerCase();
      if (activeSectionNames.has(normalized)) throw new ApplicationError('VALIDATION_FAILED', 'Active floor section names must be unique.');
      activeSectionNames.add(normalized);
    }
    if (!Number.isSafeInteger(section.sortOrder) || section.sortOrder < 0 || section.sortOrder > 1000000 || typeof section.active !== 'boolean') {
      throw new ApplicationError('VALIDATION_FAILED', 'Section ordering or active state is invalid.');
    }
  }
  const areaIds = new Set<string>();
  const areaById = new Map<string, FloorArea>();
  const sectionById = new Map<string, FloorSection>(sections.map(section => [identifier(section.sectionId, 'Section ID'), section] as const));
  for (const area of areas) {
    const id = identifier(area?.areaId, 'Area ID');
    if (areaIds.has(id)) throw new ApplicationError('VALIDATION_FAILED', 'Duplicate floor area.');
    areaIds.add(id);
    const sectionId = identifier(area.sectionId, 'Area section ID');
    if (!sectionIds.has(sectionId)) {
      throw new ApplicationError('VALIDATION_FAILED', 'Every floor area must reference a section in this layout.');
    }
    if (area.active && !sectionById.get(sectionId)?.active) {
      throw new ApplicationError('VALIDATION_FAILED', 'An active floor area must belong to an active section.');
    }
    areaById.set(id, area);
    cleanName(area.name, 'Area name'); cleanName(area.levelName, 'Level name');
    if (!Number.isSafeInteger(area.sortOrder) || area.sortOrder < 0 || area.sortOrder > 1000000 || typeof area.active !== 'boolean') {
      throw new ApplicationError('VALIDATION_FAILED', 'Area ordering or active state is invalid.');
    }
  }
  const tableIds = new Set<string>();
  for (const table of tables) {
    const id = identifier(table?.serviceUnitId, 'Service unit ID');
    if (tableIds.has(id)) throw new ApplicationError('VALIDATION_FAILED', 'A table may appear only once in the layout.');
    tableIds.add(id);
    const areaId = identifier(table.areaId, 'Table area ID');
    const area = areaById.get(areaId);
    if (!areaIds.has(areaId) || !area?.active || !sectionById.get(identifier(area.sectionId, 'Area section ID'))?.active) {
      throw new ApplicationError('VALIDATION_FAILED', 'Every positioned table must reference an active area in an active section.');
    }
    if (![table.x, table.y].every((v) => Number.isSafeInteger(v) && v >= 0 && v <= 10000)
      || ![table.width, table.height].every((v) => Number.isSafeInteger(v) && v >= 100 && v <= 10000)
      || ![0, 90, 180, 270].includes(table.rotationDegrees)
      || table.x + table.width > 10000 || table.y + table.height > 10000
      || !Number.isSafeInteger(table.sortOrder) || table.sortOrder < 0 || table.sortOrder > 1000000) {
      throw new ApplicationError('VALIDATION_FAILED', 'Table layout geometry is invalid.');
    }
  }
}
export class FloorService {
  private readonly repository: FloorRepository;
  private readonly now: () => Date;
  constructor(repository: FloorRepository, now: () => Date = () => new Date()) {
    this.repository = repository; this.now = now;
  }
  async getLayout(context: StaffContext): Promise<FloorLayout> {
    if (context.role === 'manager' || context.role === 'owner') {
      requireStaff(context, 'floor:read:all');
      return this.repository.readLayout({ tenantId: context.tenantId, outletId: context.outletId, sectionIds: null });
    }
    requireStaff(context, 'floor:read:assigned');
    return this.repository.readAssignedLayout({
      tenantId: context.tenantId, outletId: context.outletId, waiterAccountId: context.accountId,
    });
  }
  async saveLayout(context: StaffContext, input: {
    expectedLayoutVersion: number; sections: readonly FloorSection[];
    areas: readonly FloorArea[]; tables: readonly FloorTablePosition[];
  }): Promise<FloorLayout> {
    requireManager(context, 'floor:layout:write');
    const expectedLayoutVersion = safeVersion(input?.expectedLayoutVersion, 'Expected layout version');
    validateLayout(input.sections, input.areas, input.tables);
    const result = await this.repository.saveLayout({
      tenantId: context.tenantId, outletId: context.outletId, actorAccountId: context.accountId,
      expectedLayoutVersion, sections: input.sections, areas: input.areas, tables: input.tables,
      changedAt: validTimestamp(this.now()),
    });
    if (!result) throw new ApplicationError('CONFLICT_STATE', 'Floor layout changed. Refresh before saving.');
    return result;
  }
  async replaceSectionWaiters(context: StaffContext, input: {
    sectionId: string; expectedAssignmentVersion: number; waiterAccountIds: readonly string[];
  }): Promise<number> {
    requireManager(context, 'floor:assignment:write');
    const sectionId = identifier(input?.sectionId, 'Section ID');
    const expectedAssignmentVersion = safeVersion(input?.expectedAssignmentVersion, 'Expected assignment version');
    if (!Array.isArray(input.waiterAccountIds) || input.waiterAccountIds.length > 100
      || !input.waiterAccountIds.every((id) => typeof id === 'string')) {
      throw new ApplicationError('VALIDATION_FAILED', 'Waiter assignment list is invalid.');
    }
    const waiterAccountIds = [...new Set(input.waiterAccountIds.map((id) => identifier(id, 'Waiter account ID')))].sort();
    const result = await this.repository.replaceSectionWaiters({
      tenantId: context.tenantId, outletId: context.outletId, sectionId,
      actorAccountId: context.accountId, expectedAssignmentVersion, waiterAccountIds, changedAt: validTimestamp(this.now()),
    });
    if (result === null) throw new ApplicationError('CONFLICT_STATE', 'Waiter assignments changed. Refresh before saving.');
    return result;
  }

  async canAccessServiceUnitInTransaction(context: StaffContext, serviceUnitId: string, transaction: unknown): Promise<boolean> {
    if (context.actorType !== 'STAFF' || !['waiter', 'manager', 'owner'].includes(context.role)) return false;
    if (context.role === 'manager' || context.role === 'owner') {
      return context.permissions.includes('floor:read:all');
    }
    if (!context.permissions.includes('floor:read:assigned')) return false;
    let id: string;
    try { id = identifier(serviceUnitId, 'Service unit ID'); } catch { return false; }
    return this.repository.canAccessServiceUnitInTransaction({
      tenantId: context.tenantId, outletId: context.outletId,
      waiterAccountId: context.accountId, serviceUnitId: id,
    }, transaction);
  }

  async canAccessServiceUnit(context: StaffContext, serviceUnitId: string): Promise<boolean> {
    if (context.actorType !== 'STAFF' || !['waiter', 'manager', 'owner'].includes(context.role)) return false;
    if (context.role === 'manager' || context.role === 'owner') {
      return context.permissions.includes('floor:read:all');
    }
    if (!context.permissions.includes('floor:read:assigned')) return false;
    let id: string;
    try { id = identifier(serviceUnitId, 'Service unit ID'); } catch { return false; }
    return this.repository.canAccessServiceUnit({
      tenantId: context.tenantId, outletId: context.outletId,
      waiterAccountId: context.accountId, serviceUnitId: id,
    });
  }
}
