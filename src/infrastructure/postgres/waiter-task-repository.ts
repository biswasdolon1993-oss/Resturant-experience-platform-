import type { QueryResultRow } from 'pg';
import type { Database } from './database.ts';
import type { WaiterTask, WaiterTaskRepository, WaiterTaskStatus, WaiterTaskType } from '../../waiter-tasks/waiter-tasks.ts';
import { ApplicationError } from '../../shared-kernel/errors.ts';

interface Row extends QueryResultRow {
  task_id:string; tenant_id:string; outlet_id:string; service_unit_id:string; service_unit_session_id:string;
  source_type:string; source_id:string; task_type:string; status:string; created_at:Date|string;
  confirmed_at:Date|string|null; confirmed_by_account_id:string|null;
  completed_at:Date|string|null; completed_by_account_id:string|null;
}
const COLUMNS=`task_id,tenant_id,outlet_id,service_unit_id,service_unit_session_id,
 source_type,source_id,task_type,status,created_at,confirmed_at,confirmed_by_account_id,
 completed_at,completed_by_account_id`;
function date(v:Date|string|null):Date|null {
 if(v===null)return null; const d=v instanceof Date?new Date(v):new Date(v);
 if(!Number.isFinite(d.getTime()))throw new ApplicationError('INTERNAL','Database returned invalid task timestamp.');
 return d;
}
function map(r:Row):WaiterTask {
 if(r.source_type!=='ASSISTANCE_REQUEST'||!['ASSISTANCE','BILL'].includes(r.task_type)
   ||!['OPEN','CONFIRMED','DONE','CANCELLED'].includes(r.status))
  throw new ApplicationError('INTERNAL','Database returned invalid waiter task state.');
 const created=date(r.created_at); if(!created)throw new ApplicationError('INTERNAL','Task creation time is missing.');
 return Object.freeze({
  taskId:r.task_id,tenantId:r.tenant_id,outletId:r.outlet_id,serviceUnitId:r.service_unit_id,
  serviceUnitSessionId:r.service_unit_session_id,sourceType:r.source_type,sourceId:r.source_id,
  taskType:r.task_type as WaiterTaskType,status:r.status as WaiterTaskStatus,createdAt:created,
  confirmedAt:date(r.confirmed_at),confirmedByAccountId:r.confirmed_by_account_id,
  completedAt:date(r.completed_at),completedByAccountId:r.completed_by_account_id,
 });
}
export class PostgresWaiterTaskRepository implements WaiterTaskRepository {
 private readonly database:Database;
 constructor(database:Database){this.database=database;}
 async listOpen(input:{tenantId:string;outletId:string;serviceUnitIds:readonly string[]}):Promise<readonly WaiterTask[]> {
  const result=await this.database.query<Row>(
   `SELECT ${COLUMNS} FROM waiter_tasks
    WHERE tenant_id=$1 AND outlet_id=$2 AND service_unit_id=ANY($3::uuid[])
      AND status IN ('OPEN','CONFIRMED')
    ORDER BY created_at ASC,task_id ASC`,
   [input.tenantId,input.outletId,[...input.serviceUnitIds]]);
  return Object.freeze(result.rows.map(map));
 }
 async find(input:{tenantId:string;outletId:string;taskId:string}):Promise<WaiterTask|null>{
  const result=await this.database.query<Row>(
   `SELECT ${COLUMNS} FROM waiter_tasks WHERE tenant_id=$1 AND outlet_id=$2 AND task_id=$3`,
   [input.tenantId,input.outletId,input.taskId]);
  return result.rows[0]?map(result.rows[0]):null;
 }
 async transition(input:{
  tenantId:string;outletId:string;taskId:string;expectedStatus:'OPEN'|'CONFIRMED';
  nextStatus:'CONFIRMED'|'DONE';actorAccountId:string;occurredAt:Date;
 }):Promise<WaiterTask|null>{
  const fields=input.nextStatus==='CONFIRMED'
   ?`status='CONFIRMED',confirmed_at=$5,confirmed_by_account_id=$4,updated_at=$5`
   :`status='DONE',completed_at=$5,completed_by_account_id=$4,updated_at=$5`;
  return this.database.transaction(async (tx)=>{
   const result=await tx.query<Row>(
    `UPDATE waiter_tasks SET ${fields}
     WHERE tenant_id=$1 AND outlet_id=$2 AND task_id=$3 AND status=$6
     RETURNING ${COLUMNS}`,
    [input.tenantId,input.outletId,input.taskId,input.actorAccountId,input.occurredAt.toISOString(),input.expectedStatus]);
   if(!result.rows[0])return null;
   await tx.query(
    `INSERT INTO waiter_task_events
     (tenant_id,outlet_id,task_id,actor_type,actor_account_id,event_type,previous_status,next_status,occurred_at)
     VALUES ($1,$2,$3,'STAFF',$4,$5,$6,$7,$8)`,
    [input.tenantId,input.outletId,input.taskId,input.actorAccountId,input.nextStatus,
      input.expectedStatus,input.nextStatus,input.occurredAt.toISOString()]);
   return map(result.rows[0]);
  });
 }
}
