import test from 'node:test';
import assert from 'node:assert/strict';
import type { QueryResult, QueryResultRow } from 'pg';
import type { Database, SqlExecutor } from './database.ts';
import { PostgresCatalogRepository } from './catalog-repository.ts';

const categoryRow = {
  tenant_id: 'tenant-a', outlet_id: 'outlet-a', category_id: 'category-a',
  name: 'Mains', sort_order: '2', active: true,
};
const itemRow = {
  tenant_id: 'tenant-a', outlet_id: 'outlet-a', item_id: 'item-a',
  category_id: 'category-a', station_id: 'station-a', name: 'Paneer bowl',
  base_price_minor_units: '18000', available: true,
};
const groupRow = {
  tenant_id: 'tenant-a', outlet_id: 'outlet-a', item_id: 'item-a',
  group_id: 'portion', name: 'Portion', required: true,
  min_selections: 1, max_selections: 1,
};
const optionRows = [
  {
    tenant_id: 'tenant-a', outlet_id: 'outlet-a', item_id: 'item-a',
    group_id: 'portion', option_id: 'half', name: 'Half',
    price_delta_minor_units: '0', active: true,
  },
  {
    tenant_id: 'tenant-a', outlet_id: 'outlet-a', item_id: 'item-a',
    group_id: 'portion', option_id: 'full', name: 'Full',
    price_delta_minor_units: '1200', active: true,
  },
];

interface Call { readonly sql: string; readonly values: readonly unknown[]; }
function result<R extends QueryResultRow>(rows: R[]): QueryResult<R> {
  return { rows, rowCount: rows.length, command: 'SELECT' } as QueryResult<R>;
}

class FakeDatabase implements Database {
  readonly calls: Call[] = [];
  readonly transactionCalls: Call[] = [];
  queryHandler: (sql: string, values: readonly unknown[]) => QueryResult<QueryResultRow> = () => result([]);
  rolledBack = false;
  async query<R extends QueryResultRow = QueryResultRow>(
    sql: string, values: readonly unknown[] = [],
  ): Promise<QueryResult<R>> {
    this.calls.push({ sql, values });
    return this.queryHandler(sql, values) as QueryResult<R>;
  }
  async transaction<T>(work: (tx: SqlExecutor) => Promise<T>): Promise<T> {
    const tx: SqlExecutor = {
      query: async <R extends QueryResultRow = QueryResultRow>(
        sql: string, values: readonly unknown[] = [],
      ) => {
        this.transactionCalls.push({ sql, values });
        return this.queryHandler(sql, values) as QueryResult<R>;
      },
    };
    try {
      return await work(tx);
    } catch (error) {
      this.rolledBack = true;
      throw error;
    }
  }
  async close(): Promise<void> {}
}

function repository(db: FakeDatabase): PostgresCatalogRepository {
  return new PostgresCatalogRepository(db);
}

test('createCategory uses explicit tenant/outlet scope and maps returned row', async () => {
  const db = new FakeDatabase();
  db.queryHandler = () => result([categoryRow as unknown as QueryResultRow]);
  const category = await repository(db).createCategory({
    tenantId: 'tenant-a', outletId: 'outlet-a', name: 'Mains', sortOrder: 2,
  });
  assert.equal(category.categoryId, 'category-a');
  assert.equal(category.sortOrder, 2);
  assert.equal(Object.isFrozen(category), true);
  assert.deepEqual(db.calls[0].values, ['tenant-a', 'outlet-a', 'Mains', 2]);
  assert.match(db.calls[0].sql, /INSERT INTO menu_categories/);
});

test('createCategory fails safely when INSERT returns no row', async () => {
  const db = new FakeDatabase();
  await assert.rejects(repository(db).createCategory({
    tenantId: 'tenant-a', outletId: 'outlet-a', name: 'Mains', sortOrder: 0,
  }), /creation returned no record/);
});

test('listCategories is outlet scoped, ordered and returns a frozen collection', async () => {
  const db = new FakeDatabase();
  db.queryHandler = () => result([categoryRow as unknown as QueryResultRow]);
  const categories = await repository(db).listCategories('tenant-a', 'outlet-a');
  assert.equal(categories.length, 1);
  assert.equal(Object.isFrozen(categories), true);
  assert.deepEqual(db.calls[0].values, ['tenant-a', 'outlet-a']);
  assert.match(db.calls[0].sql, /tenant_id = \$1 AND outlet_id = \$2/);
  assert.match(db.calls[0].sql, /ORDER BY sort_order ASC, name ASC, category_id ASC/);
});

test('findCategory requires tenant, outlet and category identifiers together', async () => {
  const db = new FakeDatabase();
  db.queryHandler = () => result([categoryRow as unknown as QueryResultRow]);
  const found = await repository(db).findCategory('tenant-a', 'outlet-a', 'category-a');
  assert.equal(found?.categoryId, 'category-a');
  assert.deepEqual(db.calls[0].values, ['tenant-a', 'outlet-a', 'category-a']);
  assert.match(db.calls[0].sql, /tenant_id = \$1 AND outlet_id = \$2 AND category_id = \$3/);
});

test('findCategory returns null for missing or foreign-scope records', async () => {
  const db = new FakeDatabase();
  assert.equal(await repository(db).findCategory('tenant-a', 'outlet-b', 'category-a'), null);
});


test('findActiveKitchenStation is tenant/outlet scoped and requires active station', async () => {
  const db = new FakeDatabase();
  db.queryHandler = (sql) => /FROM kitchen_stations/.test(sql)
    ? result([{ station_id: 'station-a' } as unknown as QueryResultRow])
    : result([]);
  assert.equal(await repository(db).findActiveKitchenStation('tenant-a', 'outlet-a', 'station-a'), true);
  assert.deepEqual(db.calls[0].values, ['tenant-a', 'outlet-a', 'station-a']);
  assert.match(db.calls[0].sql, /tenant_id = \$1 AND outlet_id = \$2 AND station_id = \$3 AND active = TRUE/);

  db.queryHandler = () => result([]);
  assert.equal(await repository(db).findActiveKitchenStation('tenant-a', 'outlet-b', 'station-a'), false);
});

test('createItem persists item, groups and options in one transaction and reloads it', async () => {
  const db = new FakeDatabase();
  db.queryHandler = (sql) => {
    if (/FROM kitchen_stations/.test(sql)) return result([{ station_id: 'station-a' } as unknown as QueryResultRow]);
    if (/INSERT INTO menu_items/.test(sql)) return result([itemRow as unknown as QueryResultRow]);
    if (/SELECT tenant_id, outlet_id, item_id, category_id/.test(sql)) {
      return result([itemRow as unknown as QueryResultRow]);
    }
    if (/FROM customization_groups/.test(sql)) return result([groupRow as unknown as QueryResultRow]);
    if (/FROM customization_options/.test(sql)) return result(optionRows as unknown as QueryResultRow[]);
    return result([]);
  };
  const created = await repository(db).createItem({
    tenantId: 'tenant-a', outletId: 'outlet-a', categoryId: 'category-a', stationId: 'station-a',
    name: 'Paneer bowl', description: 'House bowl', basePriceMinorUnits: 18000,
    customizationGroups: [{
      groupId: 'portion', name: 'Portion', required: true, minSelections: 1, maxSelections: 1,
      options: [
        { optionId: 'half', name: 'Half', priceDeltaMinorUnits: 0, active: true },
        { optionId: 'full', name: 'Full', priceDeltaMinorUnits: 1200, active: true },
      ],
    }],
  });
  assert.equal(created.itemId, 'item-a');
  assert.equal(created.customizationGroups[0].options.length, 2);
  assert.equal(created.customizationGroups[0].options[1].priceDeltaMinorUnits, 1200);
  assert.equal(db.calls.length, 0);
  assert.equal(db.transactionCalls.length, 8);
  assert.match(db.transactionCalls[0].sql, /FROM kitchen_stations/);
  assert.match(db.transactionCalls[0].sql, /active = TRUE/);
  assert.match(db.transactionCalls[0].sql, /FOR UPDATE/);
  assert.deepEqual(db.transactionCalls[0].values, ['tenant-a', 'outlet-a', 'station-a']);
  assert.match(db.transactionCalls[1].sql, /INSERT INTO menu_items/);
  assert.deepEqual(db.transactionCalls[1].values, [
    'tenant-a', 'outlet-a', 'category-a', 'station-a', 'Paneer bowl', 'House bowl', 18000,
  ]);
  assert.match(db.transactionCalls[2].sql, /INSERT INTO customization_groups/);
  assert.match(db.transactionCalls[3].sql, /INSERT INTO customization_options/);
  assert.match(db.transactionCalls[4].sql, /INSERT INTO customization_options/);
  assert.deepEqual(db.transactionCalls[2].values.slice(0, 3), ['tenant-a', 'outlet-a', 'item-a']);
});

test('createItem propagates transaction failure so partial catalog writes roll back', async () => {
  const db = new FakeDatabase();
  db.queryHandler = (sql) => {
    if (/FROM kitchen_stations/.test(sql)) return result([{ station_id: 'station-a' } as unknown as QueryResultRow]);
    if (/INSERT INTO menu_items/.test(sql)) return result([itemRow as unknown as QueryResultRow]);
    if (/INSERT INTO customization_options/.test(sql)) throw new Error('simulated option insert failure');
    return result([]);
  };
  await assert.rejects(repository(db).createItem({
    tenantId: 'tenant-a', outletId: 'outlet-a', categoryId: 'category-a', stationId: 'station-a',
    name: 'Paneer bowl', description: '', basePriceMinorUnits: 18000,
    customizationGroups: [{
      groupId: 'portion', name: 'Portion', required: true, minSelections: 1, maxSelections: 1,
      options: [{ optionId: 'half', name: 'Half', priceDeltaMinorUnits: 0, active: true }],
    }],
  }), /simulated option insert failure/);
  assert.equal(db.rolledBack, true);
  assert.equal(db.transactionCalls.length, 4);
});

test('findItem loads only a record in the requested tenant and outlet', async () => {
  const db = new FakeDatabase();
  db.queryHandler = (sql) => {
    if (/FROM menu_items/.test(sql)) return result([itemRow as unknown as QueryResultRow]);
    if (/FROM customization_groups/.test(sql)) return result([groupRow as unknown as QueryResultRow]);
    if (/FROM customization_options/.test(sql)) return result(optionRows as unknown as QueryResultRow[]);
    return result([]);
  };
  const found = await repository(db).findItem('tenant-a', 'outlet-a', 'item-a');
  assert.equal(found?.itemId, 'item-a');
  assert.equal(found?.customizationGroups[0].groupId, 'portion');
  assert.deepEqual(db.calls[0].values, ['tenant-a', 'outlet-a', 'item-a']);
  assert.match(db.calls[0].sql, /tenant_id = \$1 AND outlet_id = \$2 AND item_id = \$3/);
});

test('findItem returns null without querying customization tables for a missing item', async () => {
  const db = new FakeDatabase();
  assert.equal(await repository(db).findItem('tenant-a', 'outlet-a', 'missing'), null);
  assert.equal(db.calls.length, 1);
});


test('listOrderableItems joins only active stations within the same tenant and outlet', async () => {
  const db = new FakeDatabase();
  db.queryHandler = (sql) => {
    if (/FROM menu_items AS item/.test(sql)) return result([itemRow as unknown as QueryResultRow]);
    if (/FROM customization_groups/.test(sql)) return result([groupRow as unknown as QueryResultRow]);
    if (/FROM customization_options/.test(sql)) return result(optionRows as unknown as QueryResultRow[]);
    return result([]);
  };
  const items = await repository(db).listOrderableItems('tenant-a', 'outlet-a');
  assert.equal(items.length, 1);
  assert.equal(items[0].stationId, 'station-a');
  assert.deepEqual(db.calls[0].values, ['tenant-a', 'outlet-a']);
  assert.match(db.calls[0].sql, /INNER JOIN kitchen_stations AS station/);
  assert.match(db.calls[0].sql, /station\.tenant_id = item\.tenant_id/);
  assert.match(db.calls[0].sql, /station\.outlet_id = item\.outlet_id/);
  assert.match(db.calls[0].sql, /station\.station_id = item\.station_id/);
  assert.match(db.calls[0].sql, /station\.active = TRUE/);
  assert.match(db.calls[0].sql, /item\.available = TRUE/);
});

test('listItems loads related customization data in batched outlet-scoped queries', async () => {
  const db = new FakeDatabase();
  db.queryHandler = (sql) => {
    if (/FROM menu_items/.test(sql)) return result([itemRow as unknown as QueryResultRow]);
    if (/FROM customization_groups/.test(sql)) return result([groupRow as unknown as QueryResultRow]);
    if (/FROM customization_options/.test(sql)) return result(optionRows as unknown as QueryResultRow[]);
    return result([]);
  };
  const items = await repository(db).listItems('tenant-a', 'outlet-a');
  assert.equal(items.length, 1);
  assert.equal(items[0].customizationGroups[0].options.length, 2);
  assert.deepEqual(db.calls[0].values, ['tenant-a', 'outlet-a']);
  assert.deepEqual(db.calls[1].values, ['tenant-a', 'outlet-a', ['item-a']]);
  assert.deepEqual(db.calls[2].values, ['tenant-a', 'outlet-a', ['item-a']]);
  assert.match(db.calls[1].sql, /item_id = ANY\(\$3::uuid\[\]\)/);
  assert.equal(Object.isFrozen(items), true);
});

test('setItemAvailability updates only the requested tenant/outlet item and reloads it', async () => {
  const db = new FakeDatabase();
  db.queryHandler = (sql) => {
    if (/UPDATE menu_items/.test(sql)) return result([{ ...itemRow, available: false } as unknown as QueryResultRow]);
    if (/FROM menu_items/.test(sql)) return result([{ ...itemRow, available: false } as unknown as QueryResultRow]);
    if (/FROM customization_groups/.test(sql)) return result([groupRow as unknown as QueryResultRow]);
    if (/FROM customization_options/.test(sql)) return result(optionRows as unknown as QueryResultRow[]);
    return result([]);
  };
  const updated = await repository(db).setItemAvailability('tenant-a', 'outlet-a', 'item-a', false);
  assert.equal(updated?.available, false);
  assert.match(db.transactionCalls[0].sql, /UPDATE menu_items/);
  assert.deepEqual(db.transactionCalls[0].values, ['tenant-a', 'outlet-a', 'item-a', false]);
});

test('setItemAvailability returns null for an item outside the requested scope', async () => {
  const db = new FakeDatabase();
  assert.equal(await repository(db).setItemAvailability('tenant-a', 'outlet-b', 'item-a', false), null);
  assert.equal(db.transactionCalls.length, 1);
});

test('database numeric values outside JavaScript safe integer range fail closed', async () => {
  const db = new FakeDatabase();
  db.queryHandler = () => result([{
    ...categoryRow, sort_order: '9007199254740992',
  } as unknown as QueryResultRow]);
  await assert.rejects(repository(db).findCategory('tenant-a', 'outlet-a', 'category-a'), /invalid catalog sort order/);
});

test('invalid persisted customization cardinality fails closed', async () => {
  const db = new FakeDatabase();
  db.queryHandler = (sql) => {
    if (/FROM menu_items/.test(sql)) return result([itemRow as unknown as QueryResultRow]);
    if (/FROM customization_groups/.test(sql)) return result([{
      ...groupRow, max_selections: 3,
    } as unknown as QueryResultRow]);
    if (/FROM customization_options/.test(sql)) return result(optionRows as unknown as QueryResultRow[]);
    return result([]);
  };
  await assert.rejects(repository(db).findItem('tenant-a', 'outlet-a', 'item-a'), /invalid customization selection limits/);
});


test('findItemSnapshot reads item, groups and options in one repeatable-read read-only transaction', async () => {
  const db = new FakeDatabase();
  db.queryHandler = (sql) => {
    if (/FROM menu_items/.test(sql)) return result([itemRow as unknown as QueryResultRow]);
    if (/FROM customization_groups/.test(sql)) return result([groupRow as unknown as QueryResultRow]);
    if (/FROM customization_options/.test(sql)) return result(optionRows as unknown as QueryResultRow[]);
    return result([]);
  };

  const found = await repository(db).findItemSnapshot('tenant-a', 'outlet-a', 'item-a');

  assert.equal(found?.name, 'Paneer bowl');
  assert.equal(found?.basePriceMinorUnits, 18000);
  assert.equal(found?.customizationGroups[0].name, 'Portion');
  assert.equal(found?.customizationGroups[0].options[1].name, 'Full');
  assert.equal(found?.customizationGroups[0].options[1].priceDeltaMinorUnits, 1200);
  assert.equal(Object.isFrozen(found), true);
  assert.equal(Object.isFrozen(found?.customizationGroups), true);
  assert.equal(db.calls.length, 0);
  assert.equal(db.transactionCalls.length, 4);
  assert.match(db.transactionCalls[0].sql, /^SET TRANSACTION ISOLATION LEVEL REPEATABLE READ, READ ONLY$/);
  assert.match(db.transactionCalls[1].sql, /FROM menu_items/);
  assert.match(db.transactionCalls[2].sql, /FROM customization_groups/);
  assert.match(db.transactionCalls[3].sql, /FROM customization_options/);
  assert.deepEqual(db.transactionCalls[1].values, ['tenant-a', 'outlet-a', 'item-a']);
  assert.deepEqual(db.transactionCalls[2].values, ['tenant-a', 'outlet-a', ['item-a']]);
  assert.deepEqual(db.transactionCalls[3].values, ['tenant-a', 'outlet-a', ['item-a']]);
});

test('findItemSnapshot returns null for a missing or foreign-scope item without reading customizations', async () => {
  const db = new FakeDatabase();

  const found = await repository(db).findItemSnapshot('tenant-a', 'outlet-b', 'item-a');

  assert.equal(found, null);
  assert.equal(db.calls.length, 0);
  assert.equal(db.transactionCalls.length, 2);
  assert.match(db.transactionCalls[0].sql, /^SET TRANSACTION ISOLATION LEVEL REPEATABLE READ, READ ONLY$/);
  assert.match(db.transactionCalls[1].sql, /tenant_id = \$1 AND outlet_id = \$2 AND item_id = \$3/);
  assert.deepEqual(db.transactionCalls[1].values, ['tenant-a', 'outlet-b', 'item-a']);
});

test('findItemSnapshot propagates snapshot query failures and rolls back the transaction', async () => {
  const db = new FakeDatabase();
  db.queryHandler = (sql) => {
    if (/FROM menu_items/.test(sql)) return result([itemRow as unknown as QueryResultRow]);
    if (/FROM customization_groups/.test(sql)) throw new Error('simulated snapshot read failure');
    return result([]);
  };

  await assert.rejects(
    repository(db).findItemSnapshot('tenant-a', 'outlet-a', 'item-a'),
    /simulated snapshot read failure/,
  );
  assert.equal(db.rolledBack, true);
  assert.match(db.transactionCalls[0].sql, /^SET TRANSACTION ISOLATION LEVEL REPEATABLE READ, READ ONLY$/);
});
