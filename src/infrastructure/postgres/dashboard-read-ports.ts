import type { QueryResultRow } from 'pg';
import type { SqlExecutor } from './database.ts';
import type {
 AssistanceDashboardReadPort, DashboardOutletScope, FloorDashboardReadPort,
 OrderDashboardReadPort, TablesDashboardReadPort, WaiterTaskDashboardReadPort,
} from '../../dashboards/composite-manager-dashboard-repository.ts';
import type { ManagerDashboardSnapshot } from '../../dashboards/manager-dashboard.ts';

interface CountRow extends QueryResultRow { count:string|number; }
interface OrderCountsRow extends QueryResultRow {
 submitted_orders:string|number;submitted_lines:string|number;preparing_lines:string|number;
 ready_lines:string|number;served_lines:string|number;
}
function count(value:unknown,field:string):number{
 const parsed=typeof value==='number'?value:typeof value==='string'&&/^\d+$/.test(value)?Number(value):NaN;
 if(!Number.isSafeInteger(parsed)||parsed<0)throw new Error('Database returned invalid dashboard '+field+'.');
 return parsed;
}
async function scalar(executor:SqlExecutor,sql:string,scope:DashboardOutletScope,field:string):Promise<number>{
 const result=await executor.query<CountRow>(sql,[scope.tenantId,scope.outletId]);
 return count(result.rows[0]?.count,field);
}
/** Reads only floor-owned layout configuration. */
export class PostgresFloorDashboardReadPort implements FloorDashboardReadPort{
 async readCounts(scope:DashboardOutletScope,executor:SqlExecutor){
  return Object.freeze({configuredTables:await scalar(executor,
   `SELECT count(*)::bigint AS count FROM floor_table_positions p
    JOIN service_units u ON u.tenant_id=p.tenant_id AND u.outlet_id=p.outlet_id
      AND u.service_unit_id=p.service_unit_id AND u.status='ACTIVE'
    JOIN floor_areas a ON a.tenant_id=p.tenant_id AND a.outlet_id=p.outlet_id
      AND a.area_id=p.area_id AND a.active=TRUE
    JOIN floor_sections s ON s.tenant_id=a.tenant_id AND s.outlet_id=a.outlet_id
      AND s.section_id=a.section_id AND s.active=TRUE
    WHERE p.tenant_id=$1 AND p.outlet_id=$2`,scope,'configured table count')});
 }
}
/** Reads only table/session-owned records. */
export class PostgresTablesDashboardReadPort implements TablesDashboardReadPort{
 async readCounts(scope:DashboardOutletScope,executor:SqlExecutor){
  return Object.freeze({activeGuestSessions:await scalar(executor,
   `SELECT count(*)::bigint AS count FROM service_unit_sessions ss
    JOIN service_units u ON u.tenant_id=ss.tenant_id AND u.outlet_id=ss.outlet_id
      AND u.service_unit_id=ss.service_unit_id AND u.status='ACTIVE'
    WHERE ss.tenant_id=$1 AND ss.outlet_id=$2 AND ss.status='OPEN'`,scope,'active guest session count')});
 }
}
/** Reads only order-owned records; no totals are described as paid revenue. */
export class PostgresOrderDashboardReadPort implements OrderDashboardReadPort{
 async readCounts(scope:DashboardOutletScope,executor:SqlExecutor):Promise<ManagerDashboardSnapshot['orders']>{
  const result=await executor.query<OrderCountsRow>(
   `SELECT
     count(DISTINCT o.order_id)::bigint AS submitted_orders,
     count(l.line_id) FILTER (WHERE l.status='SUBMITTED')::bigint AS submitted_lines,
     count(l.line_id) FILTER (WHERE l.status='IN_PREPARATION')::bigint AS preparing_lines,
     count(l.line_id) FILTER (WHERE l.status='READY')::bigint AS ready_lines,
     count(l.line_id) FILTER (WHERE l.status='SERVED')::bigint AS served_lines
    FROM customer_orders o
    LEFT JOIN order_lines l ON l.tenant_id=o.tenant_id AND l.outlet_id=o.outlet_id AND l.order_id=o.order_id
    WHERE o.tenant_id=$1 AND o.outlet_id=$2 AND o.status='SUBMITTED'`,
   [scope.tenantId,scope.outletId]);
  const row=result.rows[0];
  return Object.freeze({
   submittedOrders:count(row?.submitted_orders,'submitted order count'),
   submittedLines:count(row?.submitted_lines,'submitted line count'),
   preparingLines:count(row?.preparing_lines,'preparing line count'),
   readyLines:count(row?.ready_lines,'ready line count'),
   servedLines:count(row?.served_lines,'served line count'),
  });
 }
}
/** Reads only assistance-owned request states. Unresolved requests survive session closure. */
export class PostgresAssistanceDashboardReadPort implements AssistanceDashboardReadPort{
 async readCounts(scope:DashboardOutletScope,executor:SqlExecutor){
  const [open,acknowledged]=await Promise.all([
   scalar(executor,`SELECT count(*)::bigint AS count FROM assistance_requests
    WHERE tenant_id=$1 AND outlet_id=$2 AND status='OPEN'`,scope,'open assistance count'),
   scalar(executor,`SELECT count(*)::bigint AS count FROM assistance_requests
    WHERE tenant_id=$1 AND outlet_id=$2 AND status='ACKNOWLEDGED'`,scope,'acknowledged assistance count'),
  ]);
  return Object.freeze({open,acknowledged});
 }
}
/** Reads only waiter-task-owned states. */
export class PostgresWaiterTaskDashboardReadPort implements WaiterTaskDashboardReadPort{
 async readCounts(scope:DashboardOutletScope,executor:SqlExecutor){
  const [open,confirmed]=await Promise.all([
   scalar(executor,`SELECT count(*)::bigint AS count FROM waiter_tasks
    WHERE tenant_id=$1 AND outlet_id=$2 AND status='OPEN'`,scope,'open waiter task count'),
   scalar(executor,`SELECT count(*)::bigint AS count FROM waiter_tasks
    WHERE tenant_id=$1 AND outlet_id=$2 AND status='CONFIRMED'`,scope,'confirmed waiter task count'),
  ]);
  return Object.freeze({open,confirmed});
 }
}
