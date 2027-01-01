import type { QueryResultRow } from 'pg';
import type { Database, SqlExecutor } from './database.ts';
import { createOrderSubmittedEvent } from '../../ordering/order-submitted-event.ts';
import { PostgresOutboxRepository } from './outbox-repository.ts';
import { ApplicationError } from '../../shared-kernel/errors.ts';
import type { StaffContext } from '../../shared-kernel/request-context.ts';
import type {
  CustomerOrder, OrderCustomizationSnapshot, OrderLine, OrderLineSnapshot,
  OrderRepository, OrderScope, OrderStatus, OrderLineStatus,
} from '../../ordering/ordering.ts';

interface OrderRow extends QueryResultRow {
  tenant_id: string; outlet_id: string; order_id: string;
  service_unit_id: string; service_unit_session_id: string;
  status: string; version: string | number; subtotal_minor_units: string | number;
  customer_instructions: string; created_at: Date | string; updated_at: Date | string;
  submitted_at: Date | string | null;
}
interface LineRow extends QueryResultRow {
  tenant_id: string; outlet_id: string; order_id: string; line_id: string;
  quantity: number; unit_price_minor_units: string | number;
  line_total_minor_units: string | number; customer_instructions: string;
  item_snapshot: unknown; status: string; created_at: Date | string;
}

const ORDER_COLUMNS = `tenant_id, outlet_id, order_id, service_unit_id,
  service_unit_session_id, status, version, subtotal_minor_units,
  customer_instructions, created_at, updated_at, submitted_at`;
const LINE_COLUMNS = `tenant_id, outlet_id, order_id, line_id, quantity,
  unit_price_minor_units, line_total_minor_units, customer_instructions,
  item_snapshot, status, created_at`;

function text(value: unknown, field: string): string {
  if (typeof value !== 'string') throw new ApplicationError('INTERNAL', 'Database returned invalid ' + field + '.');
  return value;
}
function integer(value: unknown, field: string, minimum = 0): number {
  const parsed = typeof value === 'number' ? value
    : typeof value === 'string' && /^\d+$/.test(value) ? Number(value) : NaN;
  if (!Number.isSafeInteger(parsed) || parsed < minimum) {
    throw new ApplicationError('INTERNAL', 'Database returned invalid ' + field + '.');
  }
  return parsed;
}
function date(value: unknown, field: string): Date {
  const parsed = value instanceof Date ? new Date(value.getTime())
    : typeof value === 'string' ? new Date(value) : new Date(NaN);
  if (!Number.isFinite(parsed.getTime())) throw new ApplicationError('INTERNAL', 'Database returned invalid ' + field + '.');
  return parsed;
}
function nullableDate(value: unknown, field: string): Date | null {
  return value === null ? null : date(value, field);
}
function mapSnapshot(value: unknown): OrderLineSnapshot {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new ApplicationError('INTERNAL', 'Database returned an invalid order item snapshot.');
  }
  const raw = value as Record<string, unknown>;
  if (!Array.isArray(raw.customizations)) throw new ApplicationError('INTERNAL', 'Database returned invalid order customizations.');
  const customizations: OrderCustomizationSnapshot[] = raw.customizations.map((entry) => {
    if (typeof entry !== 'object' || entry === null || Array.isArray(entry)) {
      throw new ApplicationError('INTERNAL', 'Database returned an invalid customization snapshot.');
    }
    const group = entry as Record<string, unknown>;
    if (!Array.isArray(group.optionIds) || !Array.isArray(group.optionNames)
      || !group.optionIds.every((v) => typeof v === 'string')
      || !group.optionNames.every((v) => typeof v === 'string')
      || group.optionIds.length !== group.optionNames.length) {
      throw new ApplicationError('INTERNAL', 'Database returned invalid customization options.');
    }
    return Object.freeze({
      groupId: text(group.groupId, 'customization group ID'),
      groupName: text(group.groupName, 'customization group name'),
      optionIds: Object.freeze([...group.optionIds] as string[]),
      optionNames: Object.freeze([...group.optionNames] as string[]),
      priceDeltaMinorUnits: integer(group.priceDeltaMinorUnits, 'customization price adjustment'),
    });
  });
  return Object.freeze({
    itemId: text(raw.itemId, 'snapshot item ID'),
    stationId: text(raw.stationId, 'snapshot kitchen station ID'),
    itemName: text(raw.itemName, 'snapshot item name'),
    itemDescription: text(raw.itemDescription, 'snapshot item description'),
    basePriceMinorUnits: integer(raw.basePriceMinorUnits, 'snapshot base price'),
    customizations: Object.freeze(customizations),
  });
}
function mapLine(row: LineRow): OrderLine {
  if (!['DRAFT', 'SUBMITTED', 'IN_PREPARATION', 'READY', 'SERVED', 'CANCELLED'].includes(row.status)) {
    throw new ApplicationError('INTERNAL', 'Database returned an invalid order line status.');
  }
  const quantity = integer(row.quantity, 'order line quantity', 1);
  if (quantity > 99) throw new ApplicationError('INTERNAL', 'Database returned an invalid order line quantity.');
  const unitPriceMinorUnits = integer(row.unit_price_minor_units, 'order line unit price');
  const lineTotalMinorUnits = integer(row.line_total_minor_units, 'order line total');
  if (!Number.isSafeInteger(unitPriceMinorUnits * quantity)
    || unitPriceMinorUnits * quantity !== lineTotalMinorUnits) {
    throw new ApplicationError('INTERNAL', 'Database returned an inconsistent order line total.');
  }
  return Object.freeze({
    lineId: text(row.line_id, 'order line ID'),
    orderId: text(row.order_id, 'order ID'),
    tenantId: text(row.tenant_id, 'tenant ID'),
    outletId: text(row.outlet_id, 'outlet ID'),
    quantity, unitPriceMinorUnits, lineTotalMinorUnits,
    customerInstructions: text(row.customer_instructions, 'order line instructions'),
    snapshot: mapSnapshot(row.item_snapshot),
    status: row.status as OrderLineStatus,
  });
}
function mapOrder(row: OrderRow, lineRows: readonly LineRow[]): CustomerOrder {
  if (!['DRAFT', 'SUBMITTED', 'CANCELLED'].includes(row.status)) {
    throw new ApplicationError('INTERNAL', 'Database returned an invalid order status.');
  }
  const status = row.status as OrderStatus;
  const lines = lineRows.map(mapLine);
  if (lines.some((line) => line.orderId !== row.order_id
    || line.tenantId !== row.tenant_id || line.outletId !== row.outlet_id)
    || (status === 'DRAFT' && lines.some((line) => line.status !== 'DRAFT'))
    || (status === 'CANCELLED' && lines.some((line) => line.status !== 'CANCELLED'))
    || (status === 'SUBMITTED' && lines.some((line) => line.status === 'DRAFT'))) {
    throw new ApplicationError('INTERNAL', 'Database returned inconsistent order lines.');
  }
  const subtotalMinorUnits = integer(row.subtotal_minor_units, 'order subtotal');
  const computedSubtotal = lines.reduce((sum, line) => sum + line.lineTotalMinorUnits, 0);
  if (!Number.isSafeInteger(computedSubtotal) || computedSubtotal !== subtotalMinorUnits) {
    throw new ApplicationError('INTERNAL', 'Database returned an inconsistent order subtotal.');
  }
  const createdAt = date(row.created_at, 'order creation time');
  const updatedAt = date(row.updated_at, 'order update time');
  const submittedAt = nullableDate(row.submitted_at, 'order submission time');
  if ((status === 'SUBMITTED') !== (submittedAt !== null)
    || updatedAt.getTime() < createdAt.getTime()
    || (submittedAt && submittedAt.getTime() < createdAt.getTime())) {
    throw new ApplicationError('INTERNAL', 'Database returned an inconsistent order state.');
  }
  return Object.freeze({
    orderId: text(row.order_id, 'order ID'),
    tenantId: text(row.tenant_id, 'tenant ID'),
    outletId: text(row.outlet_id, 'outlet ID'),
    serviceUnitId: text(row.service_unit_id, 'service unit ID'),
    serviceUnitType: 'TABLE',
    serviceUnitSessionId: text(row.service_unit_session_id, 'guest session ID'),
    status, version: integer(row.version, 'order version', 1),
    subtotalMinorUnits,
    customerInstructions: text(row.customer_instructions, 'order instructions'),
    lines: Object.freeze(lines), createdAt, updatedAt, submittedAt,
  });
}
function validTimestamp(value: Date, field: string): Date {
  if (!(value instanceof Date) || !Number.isFinite(value.getTime())) {
    throw new ApplicationError('VALIDATION_FAILED', field + ' is invalid.');
  }
  return new Date(value.getTime());
}
function validateScope(scope: OrderScope): void {
  const identifiers: readonly [string, unknown][] = [
    ['tenantId', scope.tenantId],
    ['outletId', scope.outletId],
    ['serviceUnitId', scope.serviceUnitId],
    ['serviceUnitSessionId', scope.serviceUnitSessionId],
  ];
  for (const [key, value] of identifiers) {
    if (typeof value !== 'string' || value.trim().length === 0) {
      throw new ApplicationError('VALIDATION_FAILED', key + ' is invalid.');
    }
  }
  if (scope.serviceUnitType !== 'TABLE') {
    throw new ApplicationError('VALIDATION_FAILED', 'Only TABLE orders are enabled.');
  }
}
async function loadOrder(executor: SqlExecutor, scope: OrderScope & { orderId: string }): Promise<CustomerOrder | null> {
  const result = await executor.query<OrderRow>(
    `SELECT ${ORDER_COLUMNS} FROM customer_orders
     WHERE tenant_id = $1 AND outlet_id = $2 AND service_unit_id = $3
       AND service_unit_session_id = $4 AND order_id = $5`,
    [scope.tenantId, scope.outletId, scope.serviceUnitId, scope.serviceUnitSessionId, scope.orderId],
  );
  const row = result.rows[0];
  if (!row) return null;
  const linesResult = await executor.query<LineRow>(
    `SELECT ${LINE_COLUMNS} FROM order_lines
     WHERE tenant_id = $1 AND outlet_id = $2 AND order_id = $3
     ORDER BY created_at ASC, line_id ASC`,
    [scope.tenantId, scope.outletId, scope.orderId],
  );
  return mapOrder(row, linesResult.rows);
}

async function loadOrderByStaffScope(
  executor: SqlExecutor,
  tenantId: string,
  outletId: string,
  orderId: string,
): Promise<CustomerOrder | null> {
  const result = await executor.query<OrderRow>(
    `SELECT ${ORDER_COLUMNS} FROM customer_orders
     WHERE tenant_id = $1 AND outlet_id = $2 AND order_id = $3`,
    [tenantId, outletId, orderId],
  );
  const row = result.rows[0];
  if (!row) return null;
  const linesResult = await executor.query<LineRow>(
    `SELECT ${LINE_COLUMNS} FROM order_lines
     WHERE tenant_id = $1 AND outlet_id = $2 AND order_id = $3
     ORDER BY created_at ASC, line_id ASC`,
    [tenantId, outletId, orderId],
  );
  return mapOrder(row, linesResult.rows);
}
async function lockOpenSession(tx: SqlExecutor, scope: OrderScope): Promise<boolean> {
  const result = await tx.query(
    `SELECT service_unit_session_id FROM service_unit_sessions
     WHERE tenant_id = $1 AND outlet_id = $2 AND service_unit_id = $3
       AND service_unit_session_id = $4 AND status = 'OPEN'
     FOR UPDATE`,
    [scope.tenantId, scope.outletId, scope.serviceUnitId, scope.serviceUnitSessionId],
  );
  return result.rows.length === 1;
}

/** PostgreSQL order aggregate persistence. All aggregate mutations are transactional and version-checked. */
export class PostgresOrderRepository implements OrderRepository {
  private readonly database: Database;
  constructor(database: Database) { this.database = database; }

  async createDraft(input: OrderScope & { orderId: string; customerInstructions: string; createdAt: Date }): Promise<CustomerOrder> {
    validateScope(input);
    const createdAt = validTimestamp(input.createdAt, 'Order creation time');
    if (typeof input.orderId !== 'string' || !input.orderId.trim()
      || typeof input.customerInstructions !== 'string' || input.customerInstructions.length > 1000) {
      throw new ApplicationError('VALIDATION_FAILED', 'Order draft input is invalid.');
    }
    return this.database.transaction(async (tx) => {
      if (!await lockOpenSession(tx, input)) {
        throw new ApplicationError('CONFLICT_STATE', 'The guest session is not open.');
      }
      const inserted = await tx.query<OrderRow>(
        `INSERT INTO customer_orders
          (tenant_id, outlet_id, order_id, service_unit_id, service_unit_session_id,
           status, version, subtotal_minor_units, customer_instructions, created_at, updated_at)
         VALUES ($1, $2, $3, $4, $5, 'DRAFT', 1, 0, $6, $7, $7)
         RETURNING ${ORDER_COLUMNS}`,
        [input.tenantId, input.outletId, input.orderId, input.serviceUnitId,
          input.serviceUnitSessionId, input.customerInstructions.trim(), createdAt],
      );
      const row = inserted.rows[0];
      if (!row) throw new ApplicationError('INTERNAL', 'Order creation returned no record.');
      return mapOrder(row, []);
    });
  }

  async findOwn(input: OrderScope & { orderId: string }): Promise<CustomerOrder | null> {
    validateScope(input);
    if (typeof input.orderId !== 'string' || !input.orderId.trim()) {
      throw new ApplicationError('VALIDATION_FAILED', 'Order ID is invalid.');
    }
    return this.database.transaction(async (tx) => {
      // Both aggregate reads must share one MVCC snapshot. Under READ COMMITTED,
      // a concurrent submit/cancel could otherwise split the parent and line states.
      await tx.query('SET TRANSACTION ISOLATION LEVEL REPEATABLE READ, READ ONLY');
      return loadOrder(tx, { ...input, orderId: input.orderId.trim() });
    });
  }

  async listReadyForService(input: {
    tenantId: string; outletId: string; serviceUnitIds: readonly string[];
  }): Promise<readonly CustomerOrder[]> {
    if (!input || typeof input.tenantId !== 'string' || !input.tenantId.trim()
      || typeof input.outletId !== 'string' || !input.outletId.trim()
      || !Array.isArray(input.serviceUnitIds)
      || input.serviceUnitIds.some(id => typeof id !== 'string' || !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(id))) {
      throw new ApplicationError('VALIDATION_FAILED', 'Ready-order service scope is invalid.');
    }
    if (input.serviceUnitIds.length === 0) return Object.freeze([]);
    return this.database.transaction(async tx => {
      await tx.query('SET TRANSACTION ISOLATION LEVEL REPEATABLE READ, READ ONLY');
      const result = await tx.query<{ order_id: string }>(
        `SELECT DISTINCT o.order_id
         FROM customer_orders o
         INNER JOIN order_lines l
           ON l.tenant_id=o.tenant_id AND l.outlet_id=o.outlet_id AND l.order_id=o.order_id
         WHERE o.tenant_id=$1 AND o.outlet_id=$2
           AND o.service_unit_id=ANY($3::uuid[])
           AND o.status='SUBMITTED' AND l.status='READY'
         ORDER BY o.order_id`,
        [input.tenantId,input.outletId,[...new Set(input.serviceUnitIds)]],
      );
      const orders: CustomerOrder[] = [];
      for (const row of result.rows) {
        const order = await loadOrderByStaffScope(tx,input.tenantId,input.outletId,row.order_id);
        if (order) orders.push(order);
      }
      return Object.freeze(orders);
    });
  }

  async addLine(input: OrderScope & { orderId: string; expectedVersion: number; line: OrderLine }): Promise<CustomerOrder | null> {
    validateScope(input);
    if (!Number.isSafeInteger(input.expectedVersion) || input.expectedVersion < 1
      || input.line.orderId !== input.orderId || input.line.tenantId !== input.tenantId
      || input.line.outletId !== input.outletId || input.line.status !== 'DRAFT') {
      throw new ApplicationError('VALIDATION_FAILED', 'Order line update is invalid.');
    }
    const line = input.line;
    if (!Number.isSafeInteger(line.quantity) || line.quantity < 1 || line.quantity > 99
      || !Number.isSafeInteger(line.unitPriceMinorUnits) || line.unitPriceMinorUnits < 0
      || !Number.isSafeInteger(line.lineTotalMinorUnits)
      || line.unitPriceMinorUnits * line.quantity !== line.lineTotalMinorUnits) {
      throw new ApplicationError('VALIDATION_FAILED', 'Order line pricing is invalid.');
    }
    return this.database.transaction(async (tx) => {
      if (!await lockOpenSession(tx, input)) return null;
      const locked = await tx.query<OrderRow>(
        `SELECT ${ORDER_COLUMNS} FROM customer_orders
         WHERE tenant_id = $1 AND outlet_id = $2 AND service_unit_id = $3
           AND service_unit_session_id = $4 AND order_id = $5
         FOR UPDATE`,
        [input.tenantId, input.outletId, input.serviceUnitId, input.serviceUnitSessionId, input.orderId],
      );
      const current = locked.rows[0];
      if (!current || current.status !== 'DRAFT'
        || integer(current.version, 'order version', 1) !== input.expectedVersion) return null;
      const currentSubtotal = integer(current.subtotal_minor_units, 'order subtotal');
      const nextSubtotal = currentSubtotal + line.lineTotalMinorUnits;
      if (!Number.isSafeInteger(nextSubtotal)) {
        throw new ApplicationError('VALIDATION_FAILED', 'Order subtotal is outside the supported range.');
      }
      const inserted = await tx.query(
        `INSERT INTO order_lines
          (tenant_id, outlet_id, order_id, line_id, quantity, unit_price_minor_units,
           line_total_minor_units, customer_instructions, item_snapshot, status)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9::jsonb, 'DRAFT')`,
        [input.tenantId, input.outletId, input.orderId, line.lineId, line.quantity,
          line.unitPriceMinorUnits, line.lineTotalMinorUnits, line.customerInstructions,
          JSON.stringify(line.snapshot)],
      );
      void inserted;
      const updated = await tx.query<OrderRow>(
        `UPDATE customer_orders SET subtotal_minor_units = $6,
           version = version + 1, updated_at = now()
         WHERE tenant_id = $1 AND outlet_id = $2 AND service_unit_id = $3
           AND service_unit_session_id = $4 AND order_id = $5
           AND status = 'DRAFT' AND version = $7
         RETURNING ${ORDER_COLUMNS}`,
        [input.tenantId, input.outletId, input.serviceUnitId, input.serviceUnitSessionId,
          input.orderId, nextSubtotal, input.expectedVersion],
      );
      const row = updated.rows[0];
      if (!row) return null;
      const lines = await tx.query<LineRow>(
        `SELECT ${LINE_COLUMNS} FROM order_lines
         WHERE tenant_id = $1 AND outlet_id = $2 AND order_id = $3
         ORDER BY created_at ASC, line_id ASC`,
        [input.tenantId, input.outletId, input.orderId],
      );
      return mapOrder(row, lines.rows);
    });
  }

  async submit(input: OrderScope & { orderId: string; expectedVersion: number; submittedAt: Date }): Promise<CustomerOrder | null> {
    validateScope(input);
    const submittedAt = validTimestamp(input.submittedAt, 'Order submission time');
    if (!Number.isSafeInteger(input.expectedVersion) || input.expectedVersion < 1) {
      throw new ApplicationError('VALIDATION_FAILED', 'Order version is invalid.');
    }
    return this.database.transaction(async (tx) => {
      if (!await lockOpenSession(tx, input)) return null;
      const locked = await tx.query<OrderRow>(
        `SELECT ${ORDER_COLUMNS} FROM customer_orders
         WHERE tenant_id = $1 AND outlet_id = $2 AND service_unit_id = $3
           AND service_unit_session_id = $4 AND order_id = $5 FOR UPDATE`,
        [input.tenantId, input.outletId, input.serviceUnitId, input.serviceUnitSessionId, input.orderId],
      );
      const current = locked.rows[0];
      if (!current || current.status !== 'DRAFT'
        || integer(current.version, 'order version', 1) !== input.expectedVersion) return null;
      const count = await tx.query<{ count: string } & QueryResultRow>(
        `SELECT count(*)::text AS count FROM order_lines
         WHERE tenant_id = $1 AND outlet_id = $2 AND order_id = $3 AND status = 'DRAFT'`,
        [input.tenantId, input.outletId, input.orderId],
      );
      if (integer(count.rows[0]?.count, 'order line count') < 1) return null;
      const updated = await tx.query<OrderRow>(
        `UPDATE customer_orders SET status = 'SUBMITTED', submitted_at = $6,
           version = version + 1, updated_at = $6
         WHERE tenant_id = $1 AND outlet_id = $2 AND service_unit_id = $3
           AND service_unit_session_id = $4 AND order_id = $5
           AND status = 'DRAFT' AND version = $7
         RETURNING ${ORDER_COLUMNS}`,
        [input.tenantId, input.outletId, input.serviceUnitId, input.serviceUnitSessionId,
          input.orderId, submittedAt, input.expectedVersion],
      );
      if (!updated.rows[0]) return null;
      await tx.query(
        `UPDATE order_lines SET status = 'SUBMITTED'
         WHERE tenant_id = $1 AND outlet_id = $2 AND order_id = $3 AND status = 'DRAFT'`,
        [input.tenantId, input.outletId, input.orderId],
      );
      const lines = await tx.query<LineRow>(
        `SELECT ${LINE_COLUMNS} FROM order_lines
         WHERE tenant_id = $1 AND outlet_id = $2 AND order_id = $3
         ORDER BY created_at ASC, line_id ASC`,
        [input.tenantId, input.outletId, input.orderId],
      );
      const submittedOrder = mapOrder(updated.rows[0], lines.rows);
      const event = createOrderSubmittedEvent({
        schemaVersion: 1,
        orderId: submittedOrder.orderId,
        serviceUnitId: submittedOrder.serviceUnitId,
        serviceUnitSessionId: submittedOrder.serviceUnitSessionId,
        submittedAt: submittedAt.toISOString(),
        customerInstructions: submittedOrder.customerInstructions,
        lines: submittedOrder.lines.map((line) => ({
          lineId: line.lineId,
          stationId: line.snapshot.stationId,
          quantity: line.quantity,
          unitPriceMinorUnits: line.unitPriceMinorUnits,
          lineTotalMinorUnits: line.lineTotalMinorUnits,
          customerInstructions: line.customerInstructions,
          snapshot: {
            itemId: line.snapshot.itemId,
            itemName: line.snapshot.itemName,
            itemDescription: line.snapshot.itemDescription,
            basePriceMinorUnits: line.snapshot.basePriceMinorUnits,
            customizations: line.snapshot.customizations,
          },
        })),
      });
      await new PostgresOutboxRepository(this.database).append(tx, {
        tenantId: submittedOrder.tenantId,
        outletId: submittedOrder.outletId,
        aggregateType: 'ORDER',
        aggregateId: submittedOrder.orderId,
        aggregateSequence: 1,
        eventType: 'OrderSubmitted',
        payload: event as unknown as Record<string, unknown>,
        createdAt: submittedAt,
      });
      return submittedOrder;
    });
  }

  async cancelDraft(input: OrderScope & { orderId: string; expectedVersion: number; cancelledAt: Date }): Promise<CustomerOrder | null> {
    validateScope(input);
    const cancelledAt = validTimestamp(input.cancelledAt, 'Order cancellation time');
    if (!Number.isSafeInteger(input.expectedVersion) || input.expectedVersion < 1) {
      throw new ApplicationError('VALIDATION_FAILED', 'Order version is invalid.');
    }
    return this.database.transaction(async (tx) => {
      if (!await lockOpenSession(tx, input)) return null;
      const locked = await tx.query<OrderRow>(
        `SELECT ${ORDER_COLUMNS} FROM customer_orders
         WHERE tenant_id = $1 AND outlet_id = $2 AND service_unit_id = $3
           AND service_unit_session_id = $4 AND order_id = $5 FOR UPDATE`,
        [input.tenantId, input.outletId, input.serviceUnitId, input.serviceUnitSessionId, input.orderId],
      );
      const current = locked.rows[0];
      if (!current || current.status !== 'DRAFT'
        || integer(current.version, 'order version', 1) !== input.expectedVersion) return null;
      const updated = await tx.query<OrderRow>(
        `UPDATE customer_orders SET status = 'CANCELLED', version = version + 1,
           updated_at = $6
         WHERE tenant_id = $1 AND outlet_id = $2 AND service_unit_id = $3
           AND service_unit_session_id = $4 AND order_id = $5
           AND status = 'DRAFT' AND version = $7
         RETURNING ${ORDER_COLUMNS}`,
        [input.tenantId, input.outletId, input.serviceUnitId, input.serviceUnitSessionId,
          input.orderId, cancelledAt, input.expectedVersion],
      );
      if (!updated.rows[0]) return null;
      await tx.query(
        `UPDATE order_lines SET status = 'CANCELLED'
         WHERE tenant_id = $1 AND outlet_id = $2 AND order_id = $3 AND status = 'DRAFT'`,
        [input.tenantId, input.outletId, input.orderId],
      );
      const lines = await tx.query<LineRow>(
        `SELECT ${LINE_COLUMNS} FROM order_lines
         WHERE tenant_id = $1 AND outlet_id = $2 AND order_id = $3
         ORDER BY created_at ASC, line_id ASC`,
        [input.tenantId, input.outletId, input.orderId],
      );
      return mapOrder(updated.rows[0], lines.rows);
    });
  }

  async serveLine(input: {
    context: StaffContext;
    orderId: string;
    lineId: string;
    clientRequestId: string;
    servedAt: Date;
    authorizeScope: (
      context: StaffContext,
      serviceUnitId: string,
      transaction: unknown,
    ) => Promise<boolean>;
  }): Promise<CustomerOrder | null> {
    const context = input.context;
    for (const [field, value] of [
      ['tenantId', context?.tenantId], ['outletId', context?.outletId],
      ['accountId', context?.accountId], ['orderId', input.orderId], ['lineId', input.lineId],
    ] as const) {
      if (typeof value !== 'string' || !value.trim()) {
        throw new ApplicationError('VALIDATION_FAILED', field + ' is invalid.');
      }
    }
    if (typeof input.authorizeScope !== 'function'
      || !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(input.clientRequestId)) {
      throw new ApplicationError('VALIDATION_FAILED', 'Serving scope authorizer or client request ID is invalid.');
    }
    if (context.actorType !== 'STAFF'
      || !['waiter', 'manager', 'owner'].includes(context.role)
      || !context.permissions.includes('line:serve')) {
      throw new ApplicationError('FORBIDDEN', 'Permission to serve an order line is required.');
    }
    const servedAt = validTimestamp(input.servedAt, 'Serving time');

    return this.database.transaction(async (tx) => {
      const locked = await tx.query<{ status: string; service_unit_id: string } & QueryResultRow>(
        `SELECT line.status, parent.service_unit_id
         FROM order_lines AS line
         INNER JOIN customer_orders AS parent
           ON parent.tenant_id = line.tenant_id
          AND parent.outlet_id = line.outlet_id
          AND parent.order_id = line.order_id
         WHERE line.tenant_id = $1 AND line.outlet_id = $2
           AND line.order_id = $3 AND line.line_id = $4
           AND parent.status = 'SUBMITTED'
         FOR UPDATE OF line, parent`,
        [context.tenantId, context.outletId, input.orderId, input.lineId],
      );
      const current = locked.rows[0];
      if (!current) return null;
      if (!await input.authorizeScope(context, current.service_unit_id, tx)) {
        throw new ApplicationError('FORBIDDEN', 'Verified table assignment scope is required before serving.');
      }
      if (current.status === 'SERVED') {
        return loadOrderByStaffScope(tx, context.tenantId, context.outletId, input.orderId);
      }
      if (current.status !== 'READY') {
        throw new ApplicationError('CONFLICT_STATE', 'Only a READY order line can be served.');
      }
      const updated = await tx.query(
        `UPDATE order_lines SET status = 'SERVED'
         WHERE tenant_id = $1 AND outlet_id = $2
           AND order_id = $3 AND line_id = $4 AND status = 'READY'`,
        [context.tenantId, context.outletId, input.orderId, input.lineId],
      );
      if (updated.rowCount !== 1) {
        throw new ApplicationError('CONFLICT_STATE', 'The order line changed before it could be served.');
      }
      await tx.query(
        `INSERT INTO order_line_serving_audit (
           tenant_id, outlet_id, service_unit_id, order_id, line_id,
           actor_account_id, actor_role, previous_state, new_state,
           occurred_at, client_request_id
         )
         SELECT tenant_id, outlet_id, service_unit_id, order_id, $4,
                $5, $6, 'READY', 'SERVED', $7, $8
         FROM customer_orders
         WHERE tenant_id = $1 AND outlet_id = $2 AND order_id = $3`,
        [
          context.tenantId, context.outletId, input.orderId, input.lineId,
          context.accountId, context.role, servedAt, input.clientRequestId.toLowerCase(),
        ],
      );
      const parent = await tx.query(
        `UPDATE customer_orders
         SET version = version + 1, updated_at = GREATEST(updated_at, $4)
         WHERE tenant_id = $1 AND outlet_id = $2 AND order_id = $3
           AND status = 'SUBMITTED'`,
        [context.tenantId, context.outletId, input.orderId, servedAt],
      );
      if (parent.rowCount !== 1) {
        throw new ApplicationError('CONFLICT_STATE', 'The source order is no longer submitted.');
      }
      return loadOrderByStaffScope(tx, context.tenantId, context.outletId, input.orderId);
    });
  }

}
