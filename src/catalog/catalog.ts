import type { GuestContext, StaffContext } from '../shared-kernel/request-context.ts';
import { ApplicationError } from '../shared-kernel/errors.ts';

export interface MenuCategory {
  readonly categoryId: string;
  readonly tenantId: string;
  readonly outletId: string;
  readonly name: string;
  readonly sortOrder: number;
  readonly active: boolean;
}

export interface CustomizationOption {
  readonly optionId: string;
  readonly name: string;
  /** Signed adjustment in the same minor currency unit as the item's base price. */
  readonly priceDeltaMinorUnits: number;
  readonly active: boolean;
}

export interface CustomizationGroup {
  readonly groupId: string;
  readonly name: string;
  readonly required: boolean;
  readonly minSelections: number;
  readonly maxSelections: number;
  readonly options: readonly CustomizationOption[];
}

export interface MenuItem {
  readonly itemId: string;
  readonly tenantId: string;
  readonly outletId: string;
  readonly categoryId: string;
  /** Primary kitchen station; null is retained only for legacy unassigned records. */
  readonly stationId: string | null;
  readonly name: string;
  readonly description: string;
  readonly basePriceMinorUnits: number;
  readonly available: boolean;
  readonly customizationGroups: readonly CustomizationGroup[];
}

export interface CreateCategoryInput {
  readonly name: string;
  readonly sortOrder?: number;
}

export interface CreateMenuItemInput {
  readonly categoryId: string;
  readonly stationId: string;
  readonly name: string;
  readonly description?: string;
  readonly basePriceMinorUnits: number;
  readonly customizationGroups?: readonly CustomizationGroup[];
}

export interface SelectedCustomization {
  readonly groupId: string;
  readonly optionIds: readonly string[];
}

export interface PricedMenuSelection {
  readonly itemId: string;
  readonly basePriceMinorUnits: number;
  readonly customizationPriceDeltaMinorUnits: number;
  readonly unitPriceMinorUnits: number;
  readonly selectedCustomizations: readonly SelectedCustomization[];
}

/** Every repository method is scoped by both verified tenant and outlet IDs. */
export interface CatalogRepository {
  createCategory(input: {
    readonly tenantId: string;
    readonly outletId: string;
    readonly name: string;
    readonly sortOrder: number;
  }): Promise<MenuCategory>;
  listCategories(tenantId: string, outletId: string): Promise<readonly MenuCategory[]>;
  findCategory(tenantId: string, outletId: string, categoryId: string): Promise<MenuCategory | null>;
  findActiveKitchenStation(tenantId: string, outletId: string, stationId: string): Promise<boolean>;
  createItem(input: {
    readonly tenantId: string;
    readonly outletId: string;
    readonly categoryId: string;
    readonly stationId: string;
    readonly name: string;
    readonly description: string;
    readonly basePriceMinorUnits: number;
    readonly customizationGroups: readonly CustomizationGroup[];
  }): Promise<MenuItem>;
  findItem(tenantId: string, outletId: string, itemId: string): Promise<MenuItem | null>;
  listItems(tenantId: string, outletId: string): Promise<readonly MenuItem[]>;
  listOrderableItems(tenantId: string, outletId: string): Promise<readonly MenuItem[]>;
  setItemAvailability(
    tenantId: string,
    outletId: string,
    itemId: string,
    available: boolean,
  ): Promise<MenuItem | null>;
}

/** Optional capability for one consistent item/group/option read snapshot. */
export interface CatalogSnapshotRepository {
  findItemSnapshot(tenantId: string, outletId: string, itemId: string): Promise<MenuItem | null>;
}

const NAME_MAX = 120;
const DESCRIPTION_MAX = 2000;
const MAX_GROUPS = 30;
const MAX_OPTIONS_PER_GROUP = 50;

function cleanText(value: unknown, field: string, max: number, allowEmpty = false): string {
  if (typeof value !== 'string') {
    throw new ApplicationError('VALIDATION_FAILED', field + ' must be a string.');
  }
  const result = value.trim();
  if ((!allowEmpty && result.length === 0) || result.length > max) {
    throw new ApplicationError('VALIDATION_FAILED', field + ' has an invalid length.');
  }
  return result;
}

function validMinorUnits(value: unknown, field: string, allowNegative = false): number {
  if (!Number.isSafeInteger(value) || (allowNegative ? false : (value as number) < 0)) {
    throw new ApplicationError('VALIDATION_FAILED', field + ' must be a safe integer in minor currency units.');
  }
  return value as number;
}

function validCount(value: unknown, field: string): number {
  if (!Number.isSafeInteger(value) || (value as number) < 0) {
    throw new ApplicationError('VALIDATION_FAILED', field + ' must be a non-negative integer.');
  }
  return value as number;
}

function requireMenuWrite(context: StaffContext): void {
  if (
    context.actorType !== 'STAFF' ||
    (context.role !== 'manager' && context.role !== 'owner') ||
    !context.permissions.includes('menu:write')
  ) {
    throw new ApplicationError('FORBIDDEN', 'Menu management permission is required.');
  }
}

function validateGroups(groups: unknown): readonly CustomizationGroup[] {
  if (groups === undefined) return Object.freeze([]);
  if (!Array.isArray(groups) || groups.length > MAX_GROUPS) {
    throw new ApplicationError('VALIDATION_FAILED', 'Customization groups are invalid.');
  }

  const groupIds = new Set<string>();
  const normalized = groups.map((raw: unknown, groupIndex: number): CustomizationGroup => {
    if (!raw || typeof raw !== 'object') {
      throw new ApplicationError('VALIDATION_FAILED', 'Customization group is invalid.');
    }
    const group = raw as Record<string, unknown>;
    const groupId = cleanText(group.groupId, 'Group ID', NAME_MAX);
    if (groupIds.has(groupId)) {
      throw new ApplicationError('VALIDATION_FAILED', 'Customization group IDs must be unique.');
    }
    groupIds.add(groupId);
    const name = cleanText(group.name, 'Group name', NAME_MAX);
    if (typeof group.required !== 'boolean') {
      throw new ApplicationError('VALIDATION_FAILED', 'Group required flag must be boolean.');
    }
    if (!Array.isArray(group.options) || group.options.length === 0 || group.options.length > MAX_OPTIONS_PER_GROUP) {
      throw new ApplicationError('VALIDATION_FAILED', 'Each customization group must contain valid options.');
    }
    const minSelections = validCount(group.minSelections, 'Minimum selections');
    const maxSelections = validCount(group.maxSelections, 'Maximum selections');
    if (maxSelections < 1 || minSelections > maxSelections || maxSelections > group.options.length) {
      throw new ApplicationError('VALIDATION_FAILED', 'Customization selection limits are invalid.');
    }
    if ((group.required && minSelections < 1) || (!group.required && minSelections !== 0)) {
      throw new ApplicationError('VALIDATION_FAILED', 'Required groups need a positive minimum; optional groups must allow zero selections.');
    }
    const optionIds = new Set<string>();
    const options = group.options.map((rawOption: unknown): CustomizationOption => {
      if (!rawOption || typeof rawOption !== 'object') {
        throw new ApplicationError('VALIDATION_FAILED', 'Customization option is invalid.');
      }
      const option = rawOption as Record<string, unknown>;
      const optionId = cleanText(option.optionId, 'Option ID', NAME_MAX);
      if (optionIds.has(optionId)) {
        throw new ApplicationError('VALIDATION_FAILED', 'Option IDs must be unique within a group.');
      }
      optionIds.add(optionId);
      if (typeof option.active !== 'boolean') {
        throw new ApplicationError('VALIDATION_FAILED', 'Option active flag must be boolean.');
      }
      return Object.freeze({
        optionId,
        name: cleanText(option.name, 'Option name', NAME_MAX),
        priceDeltaMinorUnits: validMinorUnits(option.priceDeltaMinorUnits, 'Option price adjustment', true),
        active: option.active,
      });
    });
    return Object.freeze({
      groupId,
      name,
      required: group.required,
      minSelections,
      maxSelections,
      options: Object.freeze(options),
    });
  });
  return Object.freeze(normalized);
}

function requireIdentifier(value: unknown, field: string): string {
  return cleanText(value, field, 200);
}


function priceMenuItem(item: MenuItem, selections: readonly SelectedCustomization[]): PricedMenuSelection {
  const byGroup = new Map<string, readonly string[]>();
  for (const selection of selections) {
    if (!selection || typeof selection !== 'object' ||
        typeof selection.groupId !== 'string' || !Array.isArray(selection.optionIds) ||
        byGroup.has(selection.groupId)) {
      throw new ApplicationError('VALIDATION_FAILED', 'Customization selections are invalid.');
    }
    byGroup.set(selection.groupId, selection.optionIds);
  }

  let adjustment = 0;
  const normalizedSelections: SelectedCustomization[] = [];
  for (const group of item.customizationGroups) {
    const chosen = byGroup.get(group.groupId) ?? [];
    if (chosen.length < group.minSelections || chosen.length > group.maxSelections ||
        (group.required && chosen.length === 0)) {
      throw new ApplicationError('VALIDATION_FAILED', 'Customization selection count is invalid.');
    }
    if (new Set(chosen).size !== chosen.length) {
      throw new ApplicationError('VALIDATION_FAILED', 'Duplicate customization options are not allowed.');
    }
    const chosenOptions = chosen.map((optionId) => {
      const option = group.options.find((candidate) => candidate.optionId === optionId && candidate.active);
      if (!option) throw new ApplicationError('VALIDATION_FAILED', 'A selected customization is unavailable.');
      return option;
    });
    for (const option of chosenOptions) {
      adjustment += option.priceDeltaMinorUnits;
      if (!Number.isSafeInteger(adjustment)) {
        throw new ApplicationError('VALIDATION_FAILED', 'Customization price is outside the supported range.');
      }
    }
    if (chosen.length > 0) {
      normalizedSelections.push(Object.freeze({ groupId: group.groupId, optionIds: Object.freeze([...chosen]) }));
    }
  }
  if ([...byGroup.keys()].some((groupId) => !item.customizationGroups.some((group) => group.groupId === groupId))) {
    throw new ApplicationError('VALIDATION_FAILED', 'Unknown customization group.');
  }
  const unitPrice = item.basePriceMinorUnits + adjustment;
  if (!Number.isSafeInteger(unitPrice) || unitPrice < 0) {
    throw new ApplicationError('VALIDATION_FAILED', 'Calculated menu item price is invalid.');
  }
  return Object.freeze({
    itemId: item.itemId,
    basePriceMinorUnits: item.basePriceMinorUnits,
    customizationPriceDeltaMinorUnits: adjustment,
    unitPriceMinorUnits: unitPrice,
    selectedCustomizations: Object.freeze(normalizedSelections),
  });
}

/** Deterministic catalog application contract. Authentication trust is established by transport. */
export class CatalogService {
  private readonly repository: CatalogRepository;

  constructor(repository: CatalogRepository) {
    this.repository = repository;
  }

  async createCategory(context: StaffContext, input: CreateCategoryInput): Promise<MenuCategory> {
    requireMenuWrite(context);
    const sortOrder = input.sortOrder === undefined ? 0 : validCount(input.sortOrder, 'Category sort order');
    return this.repository.createCategory({
      tenantId: context.tenantId,
      outletId: context.outletId,
      name: cleanText(input?.name, 'Category name', NAME_MAX),
      sortOrder,
    });
  }

  async listMenu(context: GuestContext): Promise<{
    readonly categories: readonly MenuCategory[];
    readonly items: readonly MenuItem[];
  }> {
    if (context.actorType !== 'GUEST' || !context.permissions.includes('menu:read')) {
      throw new ApplicationError('FORBIDDEN', 'Guest menu access is required.');
    }
    const [categories, items] = await Promise.all([
      this.repository.listCategories(context.tenantId, context.outletId),
      this.repository.listOrderableItems(context.tenantId, context.outletId),
    ]);
    const activeCategories = categories.filter((category) => category.active);
    const activeCategoryIds = new Set(activeCategories.map((category) => category.categoryId));
    return Object.freeze({
      categories: Object.freeze(activeCategories),
      items: Object.freeze(items.filter(
        (item) => item.available && item.stationId !== null && activeCategoryIds.has(item.categoryId),
      )),
    });
  }

  async createItem(context: StaffContext, input: CreateMenuItemInput): Promise<MenuItem> {
    requireMenuWrite(context);
    const categoryId = requireIdentifier(input?.categoryId, 'Category ID');
    const category = await this.repository.findCategory(context.tenantId, context.outletId, categoryId);
    if (!category || !category.active) {
      throw new ApplicationError('NOT_FOUND', 'Active menu category not found.');
    }
    const stationId = requireIdentifier(input?.stationId, 'Kitchen station ID');
    const stationIsActive = await this.repository.findActiveKitchenStation(
      context.tenantId, context.outletId, stationId,
    );
    if (!stationIsActive) {
      throw new ApplicationError('NOT_FOUND', 'Active kitchen station not found in this outlet.');
    }
    return this.repository.createItem({
      tenantId: context.tenantId,
      outletId: context.outletId,
      categoryId,
      stationId,
      name: cleanText(input?.name, 'Menu item name', NAME_MAX),
      description: input.description === undefined
        ? ''
        : cleanText(input.description, 'Menu item description', DESCRIPTION_MAX, true),
      basePriceMinorUnits: validMinorUnits(input.basePriceMinorUnits, 'Base price'),
      customizationGroups: validateGroups(input.customizationGroups),
    });
  }

  async setItemAvailability(
    context: StaffContext,
    itemId: string,
    available: boolean,
  ): Promise<MenuItem> {
    requireMenuWrite(context);
    const id = requireIdentifier(itemId, 'Menu item ID');
    if (typeof available !== 'boolean') {
      throw new ApplicationError('VALIDATION_FAILED', 'Availability must be boolean.');
    }
    const updated = await this.repository.setItemAvailability(
      context.tenantId,
      context.outletId,
      id,
      available,
    );
    if (!updated) throw new ApplicationError('NOT_FOUND', 'Menu item not found.');
    return updated;
  }

  /** Returns item details and calculates price from one repository-provided catalog snapshot. */
  async getPricedItemSnapshot(
    context: GuestContext,
    itemId: string,
    selections: readonly SelectedCustomization[],
  ): Promise<{ readonly item: MenuItem; readonly pricing: PricedMenuSelection }> {
    if (context.actorType !== 'GUEST' || !context.permissions.includes('menu:read')) {
      throw new ApplicationError('FORBIDDEN', 'Guest menu access is required.');
    }
    const id = requireIdentifier(itemId, 'Menu item ID');
    if (!Array.isArray(selections)) {
      throw new ApplicationError('VALIDATION_FAILED', 'Customization selections are invalid.');
    }
    const snapshotRepository = this.repository as CatalogRepository & Partial<CatalogSnapshotRepository>;
    if (typeof snapshotRepository.findItemSnapshot !== 'function') {
      throw new ApplicationError('INTERNAL', 'Consistent catalog snapshot reads are not available.');
    }
    const item = await snapshotRepository.findItemSnapshot(context.tenantId, context.outletId, id);
    if (!item || !item.available || item.stationId === null ||
        !await this.repository.findActiveKitchenStation(context.tenantId, context.outletId, item.stationId)) {
      throw new ApplicationError('NOT_FOUND', 'Available menu item not found.');
    }
    return Object.freeze({ item, pricing: priceMenuItem(item, selections) });
  }

  /** Validates selections against the current catalog and computes price server-side. */
  async priceSelection(
    context: GuestContext,
    itemId: string,
    selections: readonly SelectedCustomization[],
  ): Promise<PricedMenuSelection> {
    if (context.actorType !== 'GUEST' || !context.permissions.includes('menu:read')) {
      throw new ApplicationError('FORBIDDEN', 'Guest menu access is required.');
    }
    const id = requireIdentifier(itemId, 'Menu item ID');
    if (!Array.isArray(selections)) {
      throw new ApplicationError('VALIDATION_FAILED', 'Customization selections are invalid.');
    }
    const item = await this.repository.findItem(context.tenantId, context.outletId, id);
    if (!item || !item.available || item.stationId === null ||
        !await this.repository.findActiveKitchenStation(context.tenantId, context.outletId, item.stationId)) {
      throw new ApplicationError('NOT_FOUND', 'Available menu item not found.');
    }
    return priceMenuItem(item, selections);
  }
}
