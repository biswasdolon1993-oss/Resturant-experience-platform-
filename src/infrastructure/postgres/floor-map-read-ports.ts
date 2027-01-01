import type { QueryResultRow } from 'pg';
import type { SqlExecutor } from './database.ts';
import type {
 FloorAssistanceReadPort,FloorMapSourceScope,FloorOrderLineReadPort,FloorSessionReadPort,
} from '../../floor/composite-floor-map-source-reader.ts';
import type { FloorMapSourceSnapshot } from '../../floor/floor-map.ts';

interface SessionRow extends QueryResultRow {service_unit_id:string;}
interface LineRow extends QueryResultRow {service_unit_id:string;line_id:string;status:string;}
interface AssistanceRow extends QueryResultRow {
 service_unit_id:string;request_id:string;request_type:string;status:string;created_at:Date|string;
}
function date(value:Date|string):Date{
 const parsed=value instanceof Date?new Date(value.getTime()):new Date(value);
 if(!Number.isFinite(parsed.getTime()))throw new Error('Database returned invalid floor source timestamp.');
 return parsed;
}
/** Table module read port: active guest sessions only, never physical occupancy. */
export class PostgresFloorSessionReadPort implements FloorSessionReadPort{
 async read(scope:FloorMapSourceScope,executor:SqlExecutor):Promise<FloorMapSourceSnapshot['sessions']>{
  const result=await executor.query<SessionRow>(
   `SELECT service_unit_id FROM service_unit_sessions
    WHERE tenant_id=$1 AND outlet_id=$2 AND service_unit_id=ANY($3::uuid[]) AND status='OPEN'`,
   [scope.tenantId,scope.outletId,[...scope.serviceUnitIds]]);
  return Object.freeze(result.rows.map(r=>Object.freeze({serviceUnitId:r.service_unit_id,active:true})));
 }
}
/** Ordering module read port: line states only, without prices or guest instructions. */
export class PostgresFloorOrderLineReadPort implements FloorOrderLineReadPort{
 async read(scope:FloorMapSourceScope,executor:SqlExecutor):Promise<FloorMapSourceSnapshot['orderLines']>{
  const result=await executor.query<LineRow>(
   `SELECT o.service_unit_id,l.line_id,l.status FROM order_lines l
    JOIN customer_orders o ON o.tenant_id=l.tenant_id AND o.outlet_id=l.outlet_id AND o.order_id=l.order_id
    WHERE l.tenant_id=$1 AND l.outlet_id=$2 AND o.service_unit_id=ANY($3::uuid[])
      AND l.status IN ('SUBMITTED','IN_PREPARATION','READY','SERVED','CANCELLED')`,
   [scope.tenantId,scope.outletId,[...scope.serviceUnitIds]]);
  return Object.freeze(result.rows.map(r=>Object.freeze({
   serviceUnitId:r.service_unit_id,lineId:r.line_id,status:r.status as FloorMapSourceSnapshot['orderLines'][number]['status'],
  })));
 }
}
/** Assistance module read port: sanitized unresolved request summary, never free text. */
export class PostgresFloorAssistanceReadPort implements FloorAssistanceReadPort{
 async read(scope:FloorMapSourceScope,executor:SqlExecutor):Promise<FloorMapSourceSnapshot['assistanceRequests']>{
  const result=await executor.query<AssistanceRow>(
   `SELECT service_unit_id,request_id,request_type,status,created_at FROM assistance_requests
    WHERE tenant_id=$1 AND outlet_id=$2 AND service_unit_id=ANY($3::uuid[])
      AND status IN ('OPEN','ACKNOWLEDGED')`,
   [scope.tenantId,scope.outletId,[...scope.serviceUnitIds]]);
  return Object.freeze(result.rows.map(r=>Object.freeze({
   serviceUnitId:r.service_unit_id,requestId:r.request_id,
   requestType:r.request_type as FloorMapSourceSnapshot['assistanceRequests'][number]['requestType'],
   status:r.status as FloorMapSourceSnapshot['assistanceRequests'][number]['status'],
   createdAt:date(r.created_at),
  })));
 }
}
