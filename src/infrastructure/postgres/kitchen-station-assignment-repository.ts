import type { QueryResultRow } from 'pg';
import type { Database } from './database.ts';
import { ApplicationError } from '../../shared-kernel/errors.ts';

interface AssignmentRow extends QueryResultRow { station_id: string; }
const UUID=/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
function uuid(value:unknown,label:string):string {
  if(typeof value!=='string'||!UUID.test(value)) throw new ApplicationError('VALIDATION_FAILED',label+' is invalid.');
  return value.toLowerCase();
}

/** Authoritative kitchen-station assignment reads. Caller identity is always server-resolved. */
export class PostgresKitchenStationAssignmentRepository {
  private readonly database:Database;
  constructor(database:Database){this.database=database;}

  async listForStaff(input:{tenantId:string;outletId:string;staffAccountId:string}):Promise<readonly string[]> {
    const tenantId=uuid(input.tenantId,'Tenant ID'),outletId=uuid(input.outletId,'Outlet ID'),staffId=uuid(input.staffAccountId,'Staff account ID');
    const result=await this.database.query<AssignmentRow>(
      `SELECT a.station_id
       FROM kitchen_station_staff_assignments a
       JOIN kitchen_stations s ON s.tenant_id=a.tenant_id AND s.outlet_id=a.outlet_id
         AND s.station_id=a.station_id AND s.active=TRUE
       JOIN staff_outlet_memberships m ON m.tenant_id=a.tenant_id AND m.outlet_id=a.outlet_id
         AND m.account_id=a.staff_account_id AND m.role='kitchen' AND m.status='ACTIVE'
       WHERE a.tenant_id=$1 AND a.outlet_id=$2 AND a.staff_account_id=$3 AND a.active=TRUE
       ORDER BY a.station_id`,
      [tenantId,outletId,staffId]);
    return Object.freeze(result.rows.map(row=>uuid(row.station_id,'Kitchen station ID')));
  }

  async canAccess(input:{tenantId:string;outletId:string;staffAccountId:string;stationId:string}):Promise<boolean> {
    const tenantId=uuid(input.tenantId,'Tenant ID'),outletId=uuid(input.outletId,'Outlet ID');
    const staffId=uuid(input.staffAccountId,'Staff account ID'),stationId=uuid(input.stationId,'Kitchen station ID');
    const result=await this.database.query(
      `SELECT 1
       FROM kitchen_station_staff_assignments a
       JOIN kitchen_stations s ON s.tenant_id=a.tenant_id AND s.outlet_id=a.outlet_id
         AND s.station_id=a.station_id AND s.active=TRUE
       JOIN staff_outlet_memberships m ON m.tenant_id=a.tenant_id AND m.outlet_id=a.outlet_id
         AND m.account_id=a.staff_account_id AND m.role='kitchen' AND m.status='ACTIVE'
       WHERE a.tenant_id=$1 AND a.outlet_id=$2 AND a.staff_account_id=$3
         AND a.station_id=$4 AND a.active=TRUE LIMIT 1`,
      [tenantId,outletId,staffId,stationId]);
    return result.rows.length===1;
  }

  async canAccessInTransaction(input:{tenantId:string;outletId:string;staffAccountId:string;stationId:string},transaction:unknown):Promise<boolean> {
    if(!transaction||typeof (transaction as {query?:unknown}).query!=='function') return false;
    const tenantId=uuid(input.tenantId,'Tenant ID'),outletId=uuid(input.outletId,'Outlet ID');
    const staffId=uuid(input.staffAccountId,'Staff account ID'),stationId=uuid(input.stationId,'Kitchen station ID');
    const executor=transaction as {query:(sql:string,values?:readonly unknown[])=>Promise<{rows:unknown[]}>};
    const result=await executor.query(
      `SELECT 1
       FROM kitchen_station_staff_assignments a
       JOIN kitchen_stations s ON s.tenant_id=a.tenant_id AND s.outlet_id=a.outlet_id
         AND s.station_id=a.station_id AND s.active=TRUE
       JOIN staff_outlet_memberships m ON m.tenant_id=a.tenant_id AND m.outlet_id=a.outlet_id
         AND m.account_id=a.staff_account_id AND m.role='kitchen' AND m.status='ACTIVE'
       WHERE a.tenant_id=$1 AND a.outlet_id=$2 AND a.staff_account_id=$3
         AND a.station_id=$4 AND a.active=TRUE LIMIT 1`,
      [tenantId,outletId,staffId,stationId]);
    return result.rows.length===1;
  }

  async replaceForStation(input:{tenantId:string;outletId:string;stationId:string;actorAccountId:string;staffAccountIds:readonly string[];changedAt:Date}):Promise<void> {
    const tenantId=uuid(input.tenantId,'Tenant ID'),outletId=uuid(input.outletId,'Outlet ID');
    const stationId=uuid(input.stationId,'Kitchen station ID'),actorId=uuid(input.actorAccountId,'Actor account ID');
    if(!Array.isArray(input.staffAccountIds)||input.staffAccountIds.length>100) throw new ApplicationError('VALIDATION_FAILED','Station assignment list is invalid.');
    const staffIds=[...new Set(input.staffAccountIds.map(id=>uuid(id,'Staff account ID')))].sort();
    if(!(input.changedAt instanceof Date)||!Number.isFinite(input.changedAt.getTime())) throw new ApplicationError('VALIDATION_FAILED','Assignment timestamp is invalid.');
    await this.database.transaction(async tx=>{
      const station=await tx.query(
        `SELECT 1 FROM kitchen_stations WHERE tenant_id=$1 AND outlet_id=$2 AND station_id=$3 AND active=TRUE FOR UPDATE`,
        [tenantId,outletId,stationId]);
      if(station.rows.length!==1) throw new ApplicationError('NOT_FOUND','Kitchen station not found.');
      if(staffIds.length){
        const valid=await tx.query(
          `SELECT account_id FROM staff_outlet_memberships
           WHERE tenant_id=$1 AND outlet_id=$2 AND role='kitchen' AND status='ACTIVE'
             AND account_id=ANY($3::uuid[])`,
          [tenantId,outletId,staffIds]);
        if(valid.rows.length!==staffIds.length) throw new ApplicationError('VALIDATION_FAILED','Every assigned account must be an active kitchen staff member in this outlet.');
      }
      const current=await tx.query<AssignmentRow>(
        `SELECT staff_account_id AS station_id FROM kitchen_station_staff_assignments
         WHERE tenant_id=$1 AND outlet_id=$2 AND station_id=$3 AND active=TRUE FOR UPDATE`,
        [tenantId,outletId,stationId]);
      const currentIds=current.rows.map(row=>row.station_id).sort();
      if(currentIds.length===staffIds.length&&currentIds.every((id,index)=>id===staffIds[index])) return;
      const at=input.changedAt.toISOString();
      for(const staffId of currentIds){
        if(staffIds.includes(staffId)) continue;
        await tx.query(
          `UPDATE kitchen_station_staff_assignments SET active=FALSE
           WHERE tenant_id=$1 AND outlet_id=$2 AND station_id=$3 AND staff_account_id=$4 AND active=TRUE`,
          [tenantId,outletId,stationId,staffId]);
        await tx.query(
          `INSERT INTO kitchen_station_assignment_events
           (tenant_id,outlet_id,station_id,staff_account_id,actor_account_id,event_type,occurred_at)
           VALUES ($1,$2,$3,$4,$5,'UNASSIGNED',$6)`,
          [tenantId,outletId,stationId,staffId,actorId,at]);
      }
      for(const staffId of staffIds){
        if(currentIds.includes(staffId)) continue;
        await tx.query(
          `INSERT INTO kitchen_station_staff_assignments
           (tenant_id,outlet_id,station_id,staff_account_id,assigned_by_account_id,assigned_at,active)
           VALUES ($1,$2,$3,$4,$5,$6,TRUE)
           ON CONFLICT (tenant_id,outlet_id,station_id,staff_account_id)
           DO UPDATE SET assigned_by_account_id=EXCLUDED.assigned_by_account_id,assigned_at=EXCLUDED.assigned_at,active=TRUE`,
          [tenantId,outletId,stationId,staffId,actorId,at]);
        await tx.query(
          `INSERT INTO kitchen_station_assignment_events
           (tenant_id,outlet_id,station_id,staff_account_id,actor_account_id,event_type,occurred_at)
           VALUES ($1,$2,$3,$4,$5,'ASSIGNED',$6)`,
          [tenantId,outletId,stationId,staffId,actorId,at]);
      }
    });
  }
}
