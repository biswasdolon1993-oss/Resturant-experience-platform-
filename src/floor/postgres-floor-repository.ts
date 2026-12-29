import type { QueryResultRow } from 'pg';
import type { Database, SqlExecutor } from '../infrastructure/postgres/database.ts';
import type {
 FloorArea, FloorLayout, FloorRepository, FloorSection, FloorTablePosition,
} from './floor.ts';
import { ApplicationError } from '../shared-kernel/errors.ts';

interface VersionRow extends QueryResultRow { layout_version:string|number; assignment_version:string|number; }
interface SectionRow extends QueryResultRow { section_id:string; name:string; sort_order:number; active:boolean; }
interface AreaRow extends QueryResultRow { area_id:string; section_id:string; name:string; level_name:string; sort_order:number; active:boolean; }
interface TableRow extends QueryResultRow {
 service_unit_id:string; area_id:string; x:number; y:number; width:number; height:number;
 rotation_degrees:number; sort_order:number;
}
interface AssignmentRow extends QueryResultRow {section_id:string;waiter_account_id:string;}
const int=(v:unknown,field:string):number=>{
 const n=typeof v==='number'?v:typeof v==='string'&&/^\d+$/.test(v)?Number(v):NaN;
 if(!Number.isSafeInteger(n)||n<0)throw new ApplicationError('INTERNAL','Invalid floor '+field+'.');
 return n;
};
const layoutVersion=(r:VersionRow|undefined)=>r?int(r.layout_version,'layout version'):1;
const assignmentVersion=(r:VersionRow|undefined)=>r?int(r.assignment_version,'assignment version'):1;
const mapSection=(r:SectionRow):FloorSection=>Object.freeze({
 sectionId:r.section_id,name:r.name,sortOrder:int(r.sort_order,'section order'),active:r.active,
});
const mapArea=(r:AreaRow):FloorArea=>Object.freeze({
 areaId:r.area_id,sectionId:r.section_id,name:r.name,levelName:r.level_name,
 sortOrder:int(r.sort_order,'area order'),active:r.active,
});
const mapTable=(r:TableRow):FloorTablePosition=>Object.freeze({
 serviceUnitId:r.service_unit_id,areaId:r.area_id,x:int(r.x,'table x'),y:int(r.y,'table y'),
 width:int(r.width,'table width'),height:int(r.height,'table height'),
 rotationDegrees:r.rotation_degrees as 0|90|180|270,sortOrder:int(r.sort_order,'table order'),
});
async function ensureVersion(tx:SqlExecutor,tenantId:string,outletId:string):Promise<VersionRow>{
 await tx.query(
  `INSERT INTO floor_outlet_versions (tenant_id,outlet_id) VALUES ($1,$2)
   ON CONFLICT (tenant_id,outlet_id) DO NOTHING`,[tenantId,outletId]);
 const result=await tx.query<VersionRow>(
  `SELECT layout_version,assignment_version FROM floor_outlet_versions
   WHERE tenant_id=$1 AND outlet_id=$2 FOR UPDATE`,[tenantId,outletId]);
 if(!result.rows[0])throw new ApplicationError('INTERNAL','Floor version row could not be initialized.');
 return result.rows[0];
}
export class PostgresFloorRepository implements FloorRepository {
 private readonly database:Database;
 constructor(database:Database){this.database=database;}
 async readLayout(input:{tenantId:string;outletId:string;sectionIds:readonly string[]|null}):Promise<FloorLayout>{
  return this.database.transaction(async tx=>{
   await tx.query('SET TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY');
   return this.readLayoutWithExecutor(tx,input.tenantId,input.outletId,input.sectionIds);
  });
 }
 async readAssignedLayout(input:{tenantId:string;outletId:string;waiterAccountId:string}):Promise<FloorLayout>{
  return this.database.transaction(async tx=>{
   await tx.query('SET TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY');
   const assigned=await tx.query<{section_id:string}>(
    `SELECT a.section_id FROM floor_section_waiter_assignments a
     JOIN floor_sections s ON s.tenant_id=a.tenant_id AND s.outlet_id=a.outlet_id AND s.section_id=a.section_id
     JOIN staff_outlet_memberships m ON m.tenant_id=a.tenant_id AND m.outlet_id=a.outlet_id
       AND m.account_id=a.waiter_account_id AND m.status='ACTIVE' AND m.role='waiter'
     WHERE a.tenant_id=$1 AND a.outlet_id=$2 AND a.waiter_account_id=$3
       AND a.active=TRUE AND s.active=TRUE ORDER BY a.section_id`,
    [input.tenantId,input.outletId,input.waiterAccountId]);
   const sectionIds=assigned.rows.map(r=>r.section_id);
   return this.readLayoutWithExecutor(tx,input.tenantId,input.outletId,sectionIds);
  });
 }
 async canAccessServiceUnit(input:{tenantId:string;outletId:string;waiterAccountId:string;serviceUnitId:string}):Promise<boolean>{
  return this.canAccessServiceUnitInTransaction(input,this.database);
 }
 async canAccessServiceUnitInTransaction(
  input:{tenantId:string;outletId:string;waiterAccountId:string;serviceUnitId:string},
  transaction:unknown,
 ):Promise<boolean>{
  if(!transaction||typeof (transaction as SqlExecutor).query!=='function')return false;
  const executor=transaction as SqlExecutor;
  const result=await executor.query(
   `SELECT 1 FROM floor_table_positions p
    JOIN floor_areas a ON a.tenant_id=p.tenant_id AND a.outlet_id=p.outlet_id AND a.area_id=p.area_id AND a.active=TRUE
    JOIN floor_sections s ON s.tenant_id=a.tenant_id AND s.outlet_id=a.outlet_id AND s.section_id=a.section_id AND s.active=TRUE
    JOIN floor_section_waiter_assignments w ON w.tenant_id=s.tenant_id AND w.outlet_id=s.outlet_id
      AND w.section_id=s.section_id AND w.active=TRUE AND w.waiter_account_id=$4
    JOIN staff_outlet_memberships m ON m.tenant_id=w.tenant_id AND m.outlet_id=w.outlet_id
      AND m.account_id=w.waiter_account_id AND m.status='ACTIVE' AND m.role='waiter'
    JOIN service_units u ON u.tenant_id=p.tenant_id AND u.outlet_id=p.outlet_id
      AND u.service_unit_id=p.service_unit_id AND u.status='ACTIVE'
    JOIN floor_sections s ON s.tenant_id=a.tenant_id AND s.outlet_id=a.outlet_id
      AND s.section_id=a.section_id AND s.active=TRUE
    WHERE p.tenant_id=$1 AND p.outlet_id=$2 AND a.active=TRUE AND p.service_unit_id=$3 LIMIT 1`,
   [input.tenantId,input.outletId,input.serviceUnitId,input.waiterAccountId]);
  return result.rows.length===1;
 }
 async saveLayout(input:{
  tenantId:string;outletId:string;actorAccountId:string;expectedLayoutVersion:number;
  sections:readonly FloorSection[];areas:readonly FloorArea[];tables:readonly FloorTablePosition[];changedAt:Date;
 }):Promise<FloorLayout|null>{
  return this.database.transaction(async tx=>{
   const versions=await ensureVersion(tx,input.tenantId,input.outletId);
   if(layoutVersion(versions)!==input.expectedLayoutVersion)return null;
   const ids=input.tables.map(t=>t.serviceUnitId);
   if(ids.length){
    const validUnits=await tx.query<{service_unit_id:string}>(
     `SELECT service_unit_id FROM service_units
      WHERE tenant_id=$1 AND outlet_id=$2 AND status='ACTIVE' AND service_unit_id=ANY($3::uuid[])`,
     [input.tenantId,input.outletId,ids]);
    if(validUnits.rows.length!==ids.length)throw new ApplicationError('VALIDATION_FAILED','Every positioned service unit must be active in this outlet.');
   }
   await tx.query(
    `SELECT u.service_unit_id FROM service_units u
     JOIN floor_table_positions p ON p.tenant_id=u.tenant_id AND p.outlet_id=u.outlet_id
       AND p.service_unit_id=u.service_unit_id
     WHERE u.tenant_id=$1 AND u.outlet_id=$2 ORDER BY u.service_unit_id FOR UPDATE OF u`,
    [input.tenantId,input.outletId]);
   const current=await tx.query<TableRow & {has_open_session:boolean;section_id:string;area_active:boolean;section_active:boolean}>(
    `SELECT p.service_unit_id,p.area_id,p.x,p.y,p.width,p.height,p.rotation_degrees,p.sort_order,
      a.section_id,a.active AS area_active,s.active AS section_active,
      EXISTS(SELECT 1 FROM service_unit_sessions s WHERE s.tenant_id=p.tenant_id AND s.outlet_id=p.outlet_id
       AND s.service_unit_id=p.service_unit_id AND s.status='OPEN') AS has_open_session
     FROM floor_table_positions p JOIN floor_areas a
       ON a.tenant_id=p.tenant_id AND a.outlet_id=p.outlet_id AND a.area_id=p.area_id
     JOIN floor_sections s ON s.tenant_id=a.tenant_id AND s.outlet_id=a.outlet_id AND s.section_id=a.section_id
     WHERE p.tenant_id=$1 AND p.outlet_id=$2 FOR UPDATE OF p,a,s`,
    [input.tenantId,input.outletId]);
   const next=new Map<string,FloorTablePosition>(input.tables.map(t=>[t.serviceUnitId,t] as const));
   const nextAreas=new Map<string,FloorArea>(input.areas.map(a=>[a.areaId,a] as const));
   for(const old of current.rows){
    if(!old.has_open_session)continue;
    const n=next.get(old.service_unit_id);
    const nextArea=n?nextAreas.get(n.areaId):undefined;
    const nextSection=input.sections.find(s=>s.sectionId===nextArea?.sectionId);
    if(!n||!nextArea||!nextSection||!nextArea.active||!nextSection.active
      ||n.areaId!==old.area_id||nextArea.sectionId!==old.section_id
      ||n.x!==old.x||n.y!==old.y||n.width!==old.width||n.height!==old.height
      ||n.rotationDegrees!==old.rotation_degrees){
      throw new ApplicationError('CONFLICT_STATE','A table with an active guest session cannot be moved or removed.');
    }
   }
   const sectionIds=input.sections.map(s=>s.sectionId);
   const inactiveSectionIds=input.sections.filter(s=>!s.active).map(s=>s.sectionId);
   if(inactiveSectionIds.length){
    const assignedInactive=await tx.query(
     `SELECT 1 FROM floor_section_waiter_assignments
      WHERE tenant_id=$1 AND outlet_id=$2 AND active=TRUE
        AND section_id=ANY($3::uuid[]) LIMIT 1`,
     [input.tenantId,input.outletId,inactiveSectionIds]);
    if(assignedInactive.rows.length)throw new ApplicationError('CONFLICT_STATE','Unassign waiters before deactivating a floor section.');
   }
   const removedSections=await tx.query(
    `SELECT 1 FROM floor_section_waiter_assignments
     WHERE tenant_id=$1 AND outlet_id=$2 AND active=TRUE
       AND NOT (section_id=ANY($3::uuid[])) LIMIT 1`,
    [input.tenantId,input.outletId,sectionIds]);
   if(removedSections.rows.length)throw new ApplicationError('CONFLICT_STATE','Unassign waiters before removing a floor section.');
   await tx.query(
    `DELETE FROM floor_section_waiter_assignments WHERE tenant_id=$1 AND outlet_id=$2
     AND active=FALSE AND NOT (section_id=ANY($3::uuid[]))`,
    [input.tenantId,input.outletId,sectionIds]);
   for(const s of input.sections){
    await tx.query(
     `INSERT INTO floor_sections (tenant_id,outlet_id,section_id,name,sort_order,active,updated_at)
      VALUES ($1,$2,$3,$4,$5,$6,$7)
      ON CONFLICT (tenant_id,outlet_id,section_id) DO UPDATE SET
       name=EXCLUDED.name,sort_order=EXCLUDED.sort_order,active=EXCLUDED.active,updated_at=EXCLUDED.updated_at`,
     [input.tenantId,input.outletId,s.sectionId,s.name.trim(),s.sortOrder,s.active,input.changedAt.toISOString()]);
   }
   for(const a of input.areas){
    await tx.query(
     `INSERT INTO floor_areas (tenant_id,outlet_id,area_id,section_id,name,level_name,sort_order,active,updated_at)
      VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)
      ON CONFLICT (tenant_id,outlet_id,area_id) DO UPDATE SET
       section_id=EXCLUDED.section_id,name=EXCLUDED.name,level_name=EXCLUDED.level_name,
       sort_order=EXCLUDED.sort_order,active=EXCLUDED.active,updated_at=EXCLUDED.updated_at`,
     [input.tenantId,input.outletId,a.areaId,a.sectionId,a.name.trim(),a.levelName.trim(),a.sortOrder,a.active,input.changedAt.toISOString()]);
   }
   await tx.query(
    `DELETE FROM floor_table_positions WHERE tenant_id=$1 AND outlet_id=$2
     AND NOT (service_unit_id=ANY($3::uuid[]))`,[input.tenantId,input.outletId,ids]);
   for(const p of input.tables){
    await tx.query(
     `INSERT INTO floor_table_positions
      (tenant_id,outlet_id,service_unit_id,area_id,x,y,width,height,rotation_degrees,sort_order,updated_at)
      VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)
      ON CONFLICT (tenant_id,outlet_id,service_unit_id) DO UPDATE SET
       area_id=EXCLUDED.area_id,x=EXCLUDED.x,y=EXCLUDED.y,width=EXCLUDED.width,height=EXCLUDED.height,
       rotation_degrees=EXCLUDED.rotation_degrees,sort_order=EXCLUDED.sort_order,updated_at=EXCLUDED.updated_at`,
     [input.tenantId,input.outletId,p.serviceUnitId,p.areaId,p.x,p.y,p.width,p.height,p.rotationDegrees,p.sortOrder,input.changedAt.toISOString()]);
   }
   const areaIds=input.areas.map(a=>a.areaId);
   await tx.query(
    `DELETE FROM floor_areas WHERE tenant_id=$1 AND outlet_id=$2
     AND NOT (area_id=ANY($3::uuid[]))`,[input.tenantId,input.outletId,areaIds]);
   await tx.query(
    `DELETE FROM floor_sections WHERE tenant_id=$1 AND outlet_id=$2
     AND NOT (section_id=ANY($3::uuid[]))`,[input.tenantId,input.outletId,sectionIds]);
   await tx.query(
    `UPDATE floor_outlet_versions SET layout_version=layout_version+1,updated_at=$3
     WHERE tenant_id=$1 AND outlet_id=$2`,[input.tenantId,input.outletId,input.changedAt.toISOString()]);
   await tx.query(
    `INSERT INTO floor_management_events
     (tenant_id,outlet_id,actor_account_id,event_type,previous_version,next_version,details,occurred_at)
     VALUES ($1,$2,$3,'LAYOUT_SAVED',$4,$5,$6::jsonb,$7)`,
    [input.tenantId,input.outletId,input.actorAccountId,layoutVersion(versions),layoutVersion(versions)+1,
     JSON.stringify({sectionIds:input.sections.map(s=>s.sectionId),areaIds:input.areas.map(a=>a.areaId),serviceUnitIds:ids}),
     input.changedAt.toISOString()]);
   return this.readLayoutWithExecutor(tx,input.tenantId,input.outletId,null);
  });
 }
 private async readLayoutWithExecutor(tx:SqlExecutor,tenantId:string,outletId:string,sectionIds:readonly string[]|null):Promise<FloorLayout>{
  const [v,s,a,t,assignments]=await Promise.all([
   tx.query<VersionRow>(`SELECT layout_version,assignment_version FROM floor_outlet_versions WHERE tenant_id=$1 AND outlet_id=$2`,[tenantId,outletId]),
   tx.query<SectionRow>(`SELECT section_id,name,sort_order,active FROM floor_sections WHERE tenant_id=$1 AND outlet_id=$2 AND ($3::uuid[] IS NULL OR section_id=ANY($3::uuid[])) ORDER BY sort_order,section_id`,[tenantId,outletId,sectionIds===null?null:[...sectionIds]]),
   tx.query<AreaRow>(`SELECT area_id,section_id,name,level_name,sort_order,active FROM floor_areas WHERE tenant_id=$1 AND outlet_id=$2 AND ($3::uuid[] IS NULL OR section_id=ANY($3::uuid[])) ORDER BY sort_order,area_id`,[tenantId,outletId,sectionIds===null?null:[...sectionIds]]),
   tx.query<TableRow>(`SELECT p.service_unit_id,p.area_id,p.x,p.y,p.width,p.height,p.rotation_degrees,p.sort_order FROM floor_table_positions p JOIN floor_areas a ON a.tenant_id=p.tenant_id AND a.outlet_id=p.outlet_id AND a.area_id=p.area_id JOIN service_units u ON u.tenant_id=p.tenant_id AND u.outlet_id=p.outlet_id AND u.service_unit_id=p.service_unit_id AND u.status='ACTIVE' JOIN floor_sections s ON s.tenant_id=a.tenant_id AND s.outlet_id=a.outlet_id AND s.section_id=a.section_id AND s.active=TRUE WHERE p.tenant_id=$1 AND p.outlet_id=$2 AND a.active=TRUE AND ($3::uuid[] IS NULL OR a.section_id=ANY($3::uuid[])) ORDER BY p.sort_order,p.service_unit_id`,[tenantId,outletId,sectionIds===null?null:[...sectionIds]]),
   tx.query<AssignmentRow>(`SELECT w.section_id,w.waiter_account_id FROM floor_section_waiter_assignments w JOIN floor_sections s ON s.tenant_id=w.tenant_id AND s.outlet_id=w.outlet_id AND s.section_id=w.section_id AND s.active=TRUE JOIN staff_outlet_memberships m ON m.tenant_id=w.tenant_id AND m.outlet_id=w.outlet_id AND m.account_id=w.waiter_account_id AND m.role='waiter' AND m.status='ACTIVE' WHERE w.tenant_id=$1 AND w.outlet_id=$2 AND w.active=TRUE AND ($3::uuid[] IS NULL OR w.section_id=ANY($3::uuid[])) ORDER BY w.section_id,w.waiter_account_id`,[tenantId,outletId,sectionIds===null?null:[...sectionIds]])
  ]);
  return Object.freeze({layoutVersion:layoutVersion(v.rows[0]),assignmentVersion:assignmentVersion(v.rows[0]),
   sections:Object.freeze(s.rows.map(mapSection)),areas:Object.freeze(a.rows.map(mapArea)),tables:Object.freeze(t.rows.map(mapTable)),
   assignments:Object.freeze(assignments.rows.map(r=>Object.freeze({sectionId:r.section_id,waiterAccountId:r.waiter_account_id}))) });
 }
 async replaceSectionWaiters(input:{
  tenantId:string;outletId:string;sectionId:string;actorAccountId:string;
  expectedAssignmentVersion:number;waiterAccountIds:readonly string[];changedAt:Date;
 }):Promise<number|null>{
  return this.database.transaction(async tx=>{
   const versions=await ensureVersion(tx,input.tenantId,input.outletId);
   if(assignmentVersion(versions)!==input.expectedAssignmentVersion)return null;
   const section=await tx.query(`SELECT 1 FROM floor_sections WHERE tenant_id=$1 AND outlet_id=$2 AND section_id=$3 AND active=TRUE`,
    [input.tenantId,input.outletId,input.sectionId]);
   if(!section.rows.length)throw new ApplicationError('NOT_FOUND','Floor section not found.');
   const currentAssignments=await tx.query<{waiter_account_id:string}>(
    `SELECT waiter_account_id FROM floor_section_waiter_assignments
     WHERE tenant_id=$1 AND outlet_id=$2 AND section_id=$3 AND active=TRUE
     ORDER BY waiter_account_id`,[input.tenantId,input.outletId,input.sectionId]);
   const currentIds=currentAssignments.rows.map(r=>r.waiter_account_id).sort();
   if(currentIds.length===input.waiterAccountIds.length
     && currentIds.every((id,index)=>id===input.waiterAccountIds[index]))return assignmentVersion(versions);
   if(input.waiterAccountIds.length){
    const valid=await tx.query<{account_id:string}>(
     `SELECT account_id FROM staff_outlet_memberships
      WHERE tenant_id=$1 AND outlet_id=$2 AND role='waiter' AND status='ACTIVE'
        AND account_id=ANY($3::uuid[])`,
     [input.tenantId,input.outletId,[...input.waiterAccountIds]]);
    if(valid.rows.length!==input.waiterAccountIds.length)throw new ApplicationError('VALIDATION_FAILED','Every assigned account must be an active waiter in this outlet.');
   }
   await tx.query(
    `UPDATE floor_section_waiter_assignments SET active=FALSE
     WHERE tenant_id=$1 AND outlet_id=$2 AND section_id=$3 AND active=TRUE`,
    [input.tenantId,input.outletId,input.sectionId]);
   for(const waiterId of input.waiterAccountIds){
    await tx.query(
     `INSERT INTO floor_section_waiter_assignments
      (tenant_id,outlet_id,section_id,waiter_account_id,assigned_by_account_id,assigned_at,active)
      VALUES ($1,$2,$3,$4,$5,$6,TRUE)
      ON CONFLICT (tenant_id,outlet_id,section_id,waiter_account_id) DO UPDATE SET
       assigned_by_account_id=EXCLUDED.assigned_by_account_id,assigned_at=EXCLUDED.assigned_at,active=TRUE`,
     [input.tenantId,input.outletId,input.sectionId,waiterId,input.actorAccountId,input.changedAt.toISOString()]);
   }
   const updated=await tx.query<VersionRow>(
    `UPDATE floor_outlet_versions SET assignment_version=assignment_version+1,updated_at=$3
     WHERE tenant_id=$1 AND outlet_id=$2 RETURNING layout_version,assignment_version`,
    [input.tenantId,input.outletId,input.changedAt.toISOString()]);
   await tx.query(
    `INSERT INTO floor_management_events
     (tenant_id,outlet_id,actor_account_id,event_type,previous_version,next_version,details,occurred_at)
     VALUES ($1,$2,$3,'SECTION_ASSIGNMENTS_REPLACED',$4,$5,$6::jsonb,$7)`,
    [input.tenantId,input.outletId,input.actorAccountId,assignmentVersion(versions),assignmentVersion(versions)+1,
     JSON.stringify({sectionId:input.sectionId,waiterAccountIds:[...input.waiterAccountIds]}),
     input.changedAt.toISOString()]);
   return assignmentVersion(updated.rows[0]);
  });
 }
}
