import type { QueryResultRow } from 'pg';
import type { Database, SqlExecutor } from './database.ts';
import { ApplicationError } from '../../shared-kernel/errors.ts';
import type {
  CatalogRepository,
  CatalogSnapshotRepository,
  CustomizationGroup,
  MenuCategory,
  MenuItem,
} from '../../catalog/catalog.ts';

interface CategoryRow extends QueryResultRow {
  tenant_id: string;
  outlet_id: string;
  category_id: string;
  name: string;
  sort_order: string | number;
  active: boolean;
}

interface ItemRow extends QueryResultRow {
  tenant_id: string;
  outlet_id: string;
  item_id: string;
  category_id: string;
  name: string;
  description: string;
  base_price_minor_units: string | number;
  available: boolean;
  station_id: string | null;
}

interface GroupRow extends QueryResultRow {
  tenant_id: string;
  outlet_id: string;
  item_id: string;
  group_id: string;
  name: string;
  required: boolean;
  min_selections: number;
  max_selections: number;
}

interface OptionRow extends QueryResultRow {
  tenant_id: string;
  outlet_id: string;
  item_id: string;
  group_id: string;
  option_id: string;
  name: string;
  price_delta_minor_units: string | number;
  active: boolean;
}

function safeInteger(value: string | number, field: string, minimum?: number): number {
  const parsed = typeof value === 'number' ? value : Number(value);
  if (!Number.isSafeInteger(parsed) || (minimum !== undefined && parsed < minimum)) {
    throw new ApplicationError('INTERNAL', 'Database returned an invalid catalog ' + field + '.');
  }
  return parsed;
}

function mapCategory(row: CategoryRow): MenuCategory {
  return Object.freeze({
    categoryId: row.category_id,
    tenantId: row.tenant_id,
    outletId: row.outlet_id,
    name: row.name,
    sortOrder: safeInteger(row.sort_order, 'sort order', 0),
    active: row.active,
  });
}

function mapItem(row: ItemRow, customizationGroups: readonly CustomizationGroup[]): MenuItem {
  return Object.freeze({
    itemId: row.item_id,
    tenantId: row.tenant_id,
    outletId: row.outlet_id,
    categoryId: row.category_id,
    stationId: row.station_id,
    name: row.name,
    description: row.description,
    basePriceMinorUnits: safeInteger(row.base_price_minor_units, 'base price', 0),
    available: row.available,
    customizationGroups: Object.freeze([...customizationGroups]),
  });
}

function mapGroups(
  groupRows: readonly GroupRow[],
  optionRows: readonly OptionRow[],
): readonly CustomizationGroup[] {
  const optionsByGroup = new Map<string, OptionRow[]>();
  for (const row of optionRows) {
    const key = row.item_id + '\u0000' + row.group_id;
    const options = optionsByGroup.get(key) ?? [];
    options.push(row);
    optionsByGroup.set(key, options);
  }

  return Object.freeze(groupRows.map((row) => {
    const key = row.item_id + '\u0000' + row.group_id;
    const options = (optionsByGroup.get(key) ?? []).map((option) => Object.freeze({
      optionId: option.option_id,
      name: option.name,
      priceDeltaMinorUnits: safeInteger(option.price_delta_minor_units, 'customization price adjustment'),
      active: option.active,
    }));
    if (options.length === 0) {
      throw new ApplicationError('INTERNAL', 'Database returned a customization group without options.');
    }
    if (
      !Number.isInteger(row.min_selections) || !Number.isInteger(row.max_selections)
      || row.min_selections < 0 || row.max_selections < 1
      || row.min_selections > row.max_selections || row.max_selections > options.length
      || (row.required && row.min_selections < 1)
      || (!row.required && row.min_selections !== 0)
    ) {
      throw new ApplicationError('INTERNAL', 'Database returned invalid customization selection limits.');
    }
    return Object.freeze({
      groupId: row.group_id,
      name: row.name,
      required: row.required,
      minSelections: row.min_selections,
      maxSelections: row.max_selections,
      options: Object.freeze(options),
    });
  }));
}

const CATEGORY_COLUMNS = 'tenant_id, outlet_id, category_id, name, sort_order, active';
const ITEM_COLUMNS = 'tenant_id, outlet_id, item_id, category_id, station_id, name, description, base_price_minor_units, available';
const GROUP_COLUMNS = 'tenant_id, outlet_id, item_id, group_id, name, required, min_selections, max_selections';
const OPTION_COLUMNS = 'tenant_id, outlet_id, item_id, group_id, option_id, name, price_delta_minor_units, active';

async function loadItems(
  executor: SqlExecutor,
  tenantId: string,
  outletId: string,
  itemRows: readonly ItemRow[],
): Promise<readonly MenuItem[]> {
  if (itemRows.length === 0) return Object.freeze([]);
  const itemIds = itemRows.map((row) => row.item_id);
  const [groupsResult, optionsResult] = await Promise.all([
    executor.query<GroupRow>(
      `SELECT ${GROUP_COLUMNS}
       FROM customization_groups
       WHERE tenant_id = $1 AND outlet_id = $2 AND item_id = ANY($3::uuid[])
       ORDER BY item_id ASC, group_id ASC`,
      [tenantId, outletId, itemIds],
    ),
    executor.query<OptionRow>(
      `SELECT ${OPTION_COLUMNS}
       FROM customization_options
       WHERE tenant_id = $1 AND outlet_id = $2 AND item_id = ANY($3::uuid[])
       ORDER BY item_id ASC, group_id ASC, option_id ASC`,
      [tenantId, outletId, itemIds],
    ),
  ]);

  const groupsByItem = new Map<string, GroupRow[]>();
  for (const group of groupsResult.rows) {
    const groups = groupsByItem.get(group.item_id) ?? [];
    groups.push(group);
    groupsByItem.set(group.item_id, groups);
  }
  const optionsByItem = new Map<string, OptionRow[]>();
  for (const option of optionsResult.rows) {
    const options = optionsByItem.get(option.item_id) ?? [];
    options.push(option);
    optionsByItem.set(option.item_id, options);
  }

  return Object.freeze(itemRows.map((row) => mapItem(
    row,
    mapGroups(groupsByItem.get(row.item_id) ?? [], optionsByItem.get(row.item_id) ?? []),
  )));
}

async function loadItem(
  executor: SqlExecutor,
  tenantId: string,
  outletId: string,
  itemId: string,
): Promise<MenuItem | null> {
  const result = await executor.query<ItemRow>(
    `SELECT ${ITEM_COLUMNS}
     FROM menu_items
     WHERE tenant_id = $1 AND outlet_id = $2 AND item_id = $3`,
    [tenantId, outletId, itemId],
  );
  const row = result.rows[0];
  if (!row) return null;
  const items = await loadItems(executor, tenantId, outletId, [row]);
  return items[0] ?? null;
}

/** PostgreSQL catalog persistence. Every read/write is explicitly tenant/outlet scoped. */
export class PostgresCatalogRepository implements CatalogRepository, CatalogSnapshotRepository {
  private readonly database: Database;

  constructor(database: Database) {
    this.database = database;
  }

  async createCategory(input: {
    readonly tenantId: string;
    readonly outletId: string;
    readonly name: string;
    readonly sortOrder: number;
  }): Promise<MenuCategory> {
    const result = await this.database.query<CategoryRow>(
      `INSERT INTO menu_categories (tenant_id, outlet_id, name, sort_order)
       VALUES ($1, $2, $3, $4)
       RETURNING ${CATEGORY_COLUMNS}`,
      [input.tenantId, input.outletId, input.name, input.sortOrder],
    );
    const row = result.rows[0];
    if (!row) throw new ApplicationError('INTERNAL', 'Catalog category creation returned no record.');
    return mapCategory(row);
  }

  async listCategories(tenantId: string, outletId: string): Promise<readonly MenuCategory[]> {
    const result = await this.database.query<CategoryRow>(
      `SELECT ${CATEGORY_COLUMNS}
       FROM menu_categories
       WHERE tenant_id = $1 AND outlet_id = $2
       ORDER BY sort_order ASC, name ASC, category_id ASC`,
      [tenantId, outletId],
    );
    return Object.freeze(result.rows.map(mapCategory));
  }

  async findCategory(tenantId: string, outletId: string, categoryId: string): Promise<MenuCategory | null> {
    const result = await this.database.query<CategoryRow>(
      `SELECT ${CATEGORY_COLUMNS}
       FROM menu_categories
       WHERE tenant_id = $1 AND outlet_id = $2 AND category_id = $3`,
      [tenantId, outletId, categoryId],
    );
    return result.rows[0] ? mapCategory(result.rows[0]) : null;
  }

  async findActiveKitchenStation(tenantId: string, outletId: string, stationId: string): Promise<boolean> {
    const result = await this.database.query<{ station_id: string } & QueryResultRow>(
      `SELECT station_id
       FROM kitchen_stations
       WHERE tenant_id = $1 AND outlet_id = $2 AND station_id = $3 AND active = TRUE`,
      [tenantId, outletId, stationId],
    );
    return result.rows.length === 1;
  }

  async createItem(input: {
    readonly tenantId: string;
    readonly outletId: string;
    readonly categoryId: string;
    readonly stationId: string;
    readonly name: string;
    readonly description: string;
    readonly basePriceMinorUnits: number;
    readonly customizationGroups: readonly CustomizationGroup[];
  }): Promise<MenuItem> {
    return this.database.transaction(async (transaction) => {
      const station = await transaction.query<{ station_id: string } & QueryResultRow>(
        `SELECT station_id
         FROM kitchen_stations
         WHERE tenant_id = $1 AND outlet_id = $2 AND station_id = $3 AND active = TRUE
         FOR UPDATE`,
        [input.tenantId, input.outletId, input.stationId],
      );
      if (station.rows.length !== 1) {
        throw new ApplicationError('NOT_FOUND', 'Active kitchen station not found in this outlet.');
      }
      const inserted = await transaction.query<ItemRow>(
        `INSERT INTO menu_items (
           tenant_id, outlet_id, category_id, station_id, name, description, base_price_minor_units
         )
         VALUES ($1, $2, $3, $4, $5, $6, $7)
         RETURNING ${ITEM_COLUMNS}`,
        [
          input.tenantId, input.outletId, input.categoryId, input.stationId, input.name,
          input.description, input.basePriceMinorUnits,
        ],
      );
      const item = inserted.rows[0];
      if (!item) throw new ApplicationError('INTERNAL', 'Catalog item creation returned no record.');

      for (const group of input.customizationGroups) {
        await transaction.query(
          `INSERT INTO customization_groups (
             tenant_id, outlet_id, item_id, group_id, name, required, min_selections, max_selections
           )
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
          [
            input.tenantId, input.outletId, item.item_id, group.groupId,
            group.name, group.required, group.minSelections, group.maxSelections,
          ],
        );
        for (const option of group.options) {
          await transaction.query(
            `INSERT INTO customization_options (
               tenant_id, outlet_id, item_id, group_id, option_id, name,
               price_delta_minor_units, active
             )
             VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
            [
              input.tenantId, input.outletId, item.item_id, group.groupId,
              option.optionId, option.name, option.priceDeltaMinorUnits, option.active,
            ],
          );
        }
      }

      const created = await loadItem(transaction, input.tenantId, input.outletId, item.item_id);
      if (!created) throw new ApplicationError('INTERNAL', 'Persisted catalog item could not be reloaded.');
      return created;
    });
  }

  /**
   * Reads the item and all customization data from one PostgreSQL MVCC snapshot.
   * REPEATABLE READ keeps the item, groups and options consistent across statements.
   */
  async findItemSnapshot(tenantId: string, outletId: string, itemId: string): Promise<MenuItem | null> {
    return this.database.transaction(async (transaction) => {
      await transaction.query('SET TRANSACTION ISOLATION LEVEL REPEATABLE READ, READ ONLY');
      return loadItem(transaction, tenantId, outletId, itemId);
    });
  }

  async findItem(tenantId: string, outletId: string, itemId: string): Promise<MenuItem | null> {
    return loadItem(this.database, tenantId, outletId, itemId);
  }

  async listOrderableItems(tenantId: string, outletId: string): Promise<readonly MenuItem[]> {
    const result = await this.database.query<ItemRow>(
      `SELECT item.tenant_id, item.outlet_id, item.item_id, item.category_id, item.station_id,
              item.name, item.description, item.base_price_minor_units, item.available
       FROM menu_items AS item
       INNER JOIN kitchen_stations AS station
         ON station.tenant_id = item.tenant_id
        AND station.outlet_id = item.outlet_id
        AND station.station_id = item.station_id
        AND station.active = TRUE
       WHERE item.tenant_id = $1 AND item.outlet_id = $2 AND item.available = TRUE
       ORDER BY item.category_id ASC, item.name ASC, item.item_id ASC`,
      [tenantId, outletId],
    );
    return loadItems(this.database, tenantId, outletId, result.rows);
  }

  async listItems(tenantId: string, outletId: string): Promise<readonly MenuItem[]> {
    const result = await this.database.query<ItemRow>(
      `SELECT ${ITEM_COLUMNS}
       FROM menu_items
       WHERE tenant_id = $1 AND outlet_id = $2
       ORDER BY category_id ASC, name ASC, item_id ASC`,
      [tenantId, outletId],
    );
    return loadItems(this.database, tenantId, outletId, result.rows);
  }

  async setItemAvailability(
    tenantId: string,
    outletId: string,
    itemId: string,
    available: boolean,
  ): Promise<MenuItem | null> {
    return this.database.transaction(async (transaction) => {
      const updated = await transaction.query<ItemRow>(
        `UPDATE menu_items
         SET available = $4, updated_at = now()
         WHERE tenant_id = $1 AND outlet_id = $2 AND item_id = $3
         RETURNING ${ITEM_COLUMNS}`,
        [tenantId, outletId, itemId, available],
      );
      if (!updated.rows[0]) return null;
      return loadItem(transaction, tenantId, outletId, itemId);
    });
  }
}
