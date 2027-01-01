import test from 'node:test';
import assert from 'node:assert/strict';
import type { QueryResult, QueryResultRow } from 'pg';
import type { Database, SqlExecutor } from './database.ts';
import { PostgresTenancyRepository } from './tenancy-repository.ts';

const now = new Date('2026-12-27T10:00:00.000Z');
const tenantRow = {
  tenant_id: 'tenant-1', display_name: 'Northstar Dining', status: 'ACTIVE',
  created_at: now, updated_at: now,
};
const outletRow = {
  tenant_id: 'tenant-1', outlet_id: 'outlet-1', display_name: 'Downtown',
  status: 'ACTIVE', created_at: now, updated_at: now,
};

interface Call { readonly sql: string; readonly values: readonly unknown[]; }
class FakeDatabase implements Database {
  readonly calls: Call[] = [];
  readonly transactionCalls: Call[] = [];
  queryHandler: (sql: string, values: readonly unknown[]) => QueryResult<QueryResultRow> = () => result([]);
  closed = false;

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
    return work(tx);
  }
  async close(): Promise<void> { this.closed = true; }
}
function result<R extends QueryResultRow>(rows: R[]): QueryResult<R> {
  return { rows, rowCount: rows.length, command: 'SELECT' } as QueryResult<R>;
}
function makeRepository(db: FakeDatabase): PostgresTenancyRepository {
  return new PostgresTenancyRepository(db);
}

test('createTenant inserts only the supplied display name and maps returned row', async () => {
  const db = new FakeDatabase();
  db.queryHandler = () => result([tenantRow as unknown as QueryResultRow]);
  const tenant = await makeRepository(db).createTenant({ displayName: 'Northstar Dining' });
  assert.equal(tenant.tenantId, 'tenant-1');
  assert.equal(tenant.displayName, 'Northstar Dining');
  assert.deepEqual(db.calls[0].values, ['Northstar Dining']);
  assert.match(db.calls[0].sql, /INSERT INTO tenants/);
  assert.equal(Object.isFrozen(tenant), true);
});

test('createTenant fails safely if INSERT returns no row', async () => {
  const db = new FakeDatabase();
  await assert.rejects(makeRepository(db).createTenant({ displayName: 'Northstar' }), /Tenant creation returned no record/);
});

test('findTenant scopes lookup by tenant ID parameter', async () => {
  const db = new FakeDatabase();
  db.queryHandler = () => result([tenantRow as unknown as QueryResultRow]);
  const tenant = await makeRepository(db).findTenant('tenant-1');
  assert.equal(tenant?.tenantId, 'tenant-1');
  assert.deepEqual(db.calls[0].values, ['tenant-1']);
  assert.match(db.calls[0].sql, /WHERE tenant_id = \$1/);
});

test('findTenant returns null when no tenant exists', async () => {
  const db = new FakeDatabase();
  assert.equal(await makeRepository(db).findTenant('missing'), null);
});

test('updateTenant uses parameterized fields and tenant-scoped predicate', async () => {
  const db = new FakeDatabase();
  db.queryHandler = () => result([{ ...tenantRow, display_name: 'Updated Name' } as unknown as QueryResultRow]);
  const updated = await makeRepository(db).updateTenant('tenant-1', { displayName: 'Updated Name' });
  assert.equal(updated?.displayName, 'Updated Name');
  assert.deepEqual(db.calls[0].values, ['Updated Name', 'tenant-1']);
  assert.match(db.calls[0].sql, /WHERE tenant_id = \$2/);
});

test('empty tenant update performs a scoped read without issuing UPDATE', async () => {
  const db = new FakeDatabase();
  db.queryHandler = () => result([tenantRow as unknown as QueryResultRow]);
  const current = await makeRepository(db).updateTenant('tenant-1', {});
  assert.equal(current?.tenantId, 'tenant-1');
  assert.equal(db.calls.length, 1);
  assert.match(db.calls[0].sql, /SELECT/);
});

test('createOutlet derives persisted tenant scope from its explicit input', async () => {
  const db = new FakeDatabase();
  db.queryHandler = () => result([outletRow as unknown as QueryResultRow]);
  const outlet = await makeRepository(db).createOutlet({ tenantId: 'tenant-1', displayName: 'Downtown' });
  assert.equal(outlet.outletId, 'outlet-1');
  assert.deepEqual(db.calls[0].values, ['tenant-1', 'Downtown']);
  assert.match(db.calls[0].sql, /INSERT INTO outlets/);
});

test('findOutlet always matches tenant and outlet IDs together', async () => {
  const db = new FakeDatabase();
  db.queryHandler = () => result([outletRow as unknown as QueryResultRow]);
  const outlet = await makeRepository(db).findOutlet('tenant-1', 'outlet-1');
  assert.equal(outlet?.tenantId, 'tenant-1');
  assert.deepEqual(db.calls[0].values, ['tenant-1', 'outlet-1']);
  assert.match(db.calls[0].sql, /tenant_id = \$1 AND outlet_id = \$2/);
});

test('listOutlets is tenant-scoped, deterministically ordered, and frozen', async () => {
  const db = new FakeDatabase();
  db.queryHandler = () => result([outletRow as unknown as QueryResultRow]);
  const outlets = await makeRepository(db).listOutlets('tenant-1');
  assert.equal(outlets.length, 1);
  assert.equal(Object.isFrozen(outlets), true);
  assert.deepEqual(db.calls[0].values, ['tenant-1']);
  assert.match(db.calls[0].sql, /WHERE tenant_id = \$1/);
  assert.match(db.calls[0].sql, /ORDER BY display_name ASC, outlet_id ASC/);
});

test('updateOutlet locks the tenant-scoped row before validating and updating', async () => {
  const db = new FakeDatabase();
  db.queryHandler = (sql) => {
    if (/SELECT/.test(sql)) return result([outletRow as unknown as QueryResultRow]);
    return result([{ ...outletRow, status: 'SUSPENDED' } as unknown as QueryResultRow]);
  };
  const updated = await makeRepository(db).updateOutlet('tenant-1', 'outlet-1', { status: 'SUSPENDED' });
  assert.equal(updated?.status, 'SUSPENDED');
  assert.match(db.transactionCalls[0].sql, /FOR UPDATE/);
  assert.deepEqual(db.transactionCalls[0].values, ['tenant-1', 'outlet-1']);
  assert.match(db.transactionCalls[1].sql, /UPDATE outlets/);
});

test('updateOutlet rejects reactivation of a closed outlet under the row lock', async () => {
  const db = new FakeDatabase();
  db.queryHandler = () => result([{ ...outletRow, status: 'CLOSED' } as unknown as QueryResultRow]);
  await assert.rejects(
    makeRepository(db).updateOutlet('tenant-1', 'outlet-1', { status: 'ACTIVE' }),
    (error: unknown) => (error as { code?: string }).code === 'CONFLICT_STATE',
  );
  assert.equal(db.transactionCalls.length, 1);
  assert.match(db.transactionCalls[0].sql, /FOR UPDATE/);
});

test('updateOutlet returns null for an outlet outside the tenant scope or missing', async () => {
  const db = new FakeDatabase();
  db.queryHandler = () => result([]);
  assert.equal(await makeRepository(db).updateOutlet('tenant-1', 'other-outlet', { displayName: 'x' }), null);
  assert.equal(db.transactionCalls.length, 1);
});

test('updateOutlet with no fields returns the locked current record without UPDATE', async () => {
  const db = new FakeDatabase();
  db.queryHandler = () => result([outletRow as unknown as QueryResultRow]);
  const current = await makeRepository(db).updateOutlet('tenant-1', 'outlet-1', {});
  assert.equal(current?.outletId, 'outlet-1');
  assert.equal(db.transactionCalls.length, 1);
  assert.equal(db.transactionCalls.some((call) => /^\s*UPDATE\b/i.test(call.sql)), false);
});

test('invalid database timestamps fail closed as an internal application error', async () => {
  const db = new FakeDatabase();
  db.queryHandler = () => result([{ ...tenantRow, created_at: 'not-a-date' } as unknown as QueryResultRow]);
  await assert.rejects(makeRepository(db).findTenant('tenant-1'), /invalid timestamp/);
});
