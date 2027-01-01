import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { isIP } from 'node:net';
import { Pool } from 'pg';
import type { QueryResult, QueryResultRow } from 'pg';
import type { Database, SqlExecutor } from '../infrastructure/postgres/database.ts';
import { PostgresFloorRepository } from './postgres-floor-repository.ts';
import { CompositeManagerDashboardRepository } from '../dashboards/composite-manager-dashboard-repository.ts';
import {
 PostgresAssistanceDashboardReadPort,PostgresFloorDashboardReadPort,PostgresOrderDashboardReadPort,
 PostgresTablesDashboardReadPort,PostgresWaiterTaskDashboardReadPort,
} from '../infrastructure/postgres/dashboard-read-ports.ts';
import type { FloorSection,FloorArea,FloorTablePosition } from './floor.ts';
import { FloorService } from './floor.ts';
import { FloorMapReadService } from './floor-map.ts';
import { CompositeFloorMapSourceReader } from './composite-floor-map-source-reader.ts';
import {
 PostgresFloorAssistanceReadPort,PostgresFloorOrderLineReadPort,PostgresFloorSessionReadPort,
} from '../infrastructure/postgres/floor-map-read-ports.ts';
import type { StaffContext } from '../shared-kernel/request-context.ts';

const connectionString=process.env.TEST_DATABASE_URL;
test('PostgreSQL floor layout and waiter assignment are scoped, versioned and audited',{
 skip:!connectionString?'Set TEST_DATABASE_URL to an explicitly designated disposable test database.':false,
},async()=>{
 const url=new URL(connectionString!);
 const dbName=url.pathname.replace(/^\/+/, '');
 const host=url.hostname.replace(/^\[|\]$/g,'').toLowerCase();
 const loopback=host==='localhost'||(isIP(host)===4&&Number(host.split('.')[0])===127)||(isIP(host)===6&&host==='::1');
 if(!loopback)throw new Error('Refusing to run against a non-loopback database host.');
 if(!/(^|[_-])test($|[_-])/i.test(dbName))throw new Error('Refusing to run against a database not explicitly named as a test database.');
 const pool=new Pool({connectionString,max:1,connectionTimeoutMillis:5000});
 const client=await pool.connect();
 await client.query('BEGIN');
 let sequence=0;
 const query=async<R extends QueryResultRow=QueryResultRow>(sql:string,values:readonly unknown[]=[]):Promise<QueryResult<R>>=>{
  if(sql.startsWith('SET TRANSACTION ISOLATION LEVEL')){
   return {command:'SET',rowCount:0,oid:0,fields:[],rows:[]} as unknown as QueryResult<R>;
  }
  return await client.query(sql,[...values]) as QueryResult<R>;
 };
 const database:Database={
  query,
  async transaction<T>(work:(tx:SqlExecutor)=>Promise<T>):Promise<T>{
   const name='floor_test_'+(++sequence);
   await client.query('SAVEPOINT '+name);
   try{const value=await work({query});await client.query('RELEASE SAVEPOINT '+name);return value;}
   catch(error){await client.query('ROLLBACK TO SAVEPOINT '+name);await client.query('RELEASE SAVEPOINT '+name);throw error;}
  },
  async close(){try{await client.query('ROLLBACK');}finally{client.release();await pool.end();}},
 };
 try{
  const tenantId=randomUUID(),outletId=randomUUID(),tableId=randomUUID(),sessionId=randomUUID();
  const waiterId=randomUUID(),managerId=randomUUID(),sectionId=randomUUID(),areaId=randomUUID();
  await database.query('INSERT INTO tenants (tenant_id,display_name) VALUES ($1,$2)',[tenantId,'Floor test '+tenantId]);
  await database.query('INSERT INTO outlets (tenant_id,outlet_id,display_name) VALUES ($1,$2,$3)',[tenantId,outletId,'Floor test outlet']);
  await database.query(`INSERT INTO service_units (tenant_id,outlet_id,service_unit_id,unit_type,display_name,status)
   VALUES ($1,$2,$3,'TABLE','Floor test table','ACTIVE')`,[tenantId,outletId,tableId]);
  await database.query(`INSERT INTO service_unit_sessions
   (tenant_id,outlet_id,service_unit_id,service_unit_session_id,status,opened_at)
   VALUES ($1,$2,$3,$4,'OPEN',$5)`,[tenantId,outletId,tableId,sessionId,new Date(Date.now()-60000)]);
  for(const [accountId,role] of [[waiterId,'waiter'],[managerId,'manager']] as const){
   await database.query(`INSERT INTO staff_accounts (tenant_id,account_id,email_normalized,password_hash)
    VALUES ($1,$2,$3,'integration-test-hash')`,[tenantId,accountId,'floor-'+role+'-'+accountId+'@example.test']);
   await database.query(`INSERT INTO staff_outlet_memberships (tenant_id,outlet_id,account_id,role,status)
    VALUES ($1,$2,$3,$4,'ACTIVE')`,[tenantId,outletId,accountId,role]);
  }
  const repository=new PostgresFloorRepository(database);
  const section:FloorSection={sectionId,name:'Main',sortOrder:0,active:true};
  const area:FloorArea={areaId,sectionId,name:'Dining',levelName:'MAIN',sortOrder:0,active:true};
  const position:FloorTablePosition={serviceUnitId:tableId,areaId,x:100,y:100,width:800,height:800,rotationDegrees:0,sortOrder:0};
  const saved=await repository.saveLayout({tenantId,outletId,actorAccountId:managerId,expectedLayoutVersion:1,
   sections:[section],areas:[area],tables:[position],changedAt:new Date()});
  assert.ok(saved);
  assert.equal(saved.layoutVersion,2);
  const assignmentVersion=await repository.replaceSectionWaiters({tenantId,outletId,sectionId,
   actorAccountId:managerId,expectedAssignmentVersion:1,waiterAccountIds:[waiterId],changedAt:new Date()});
  assert.equal(assignmentVersion,2);
  const unchangedAssignmentVersion=await repository.replaceSectionWaiters({tenantId,outletId,sectionId,
   actorAccountId:managerId,expectedAssignmentVersion:2,waiterAccountIds:[waiterId],changedAt:new Date()});
  assert.equal(unchangedAssignmentVersion,2);
  const layout=await repository.readLayout({tenantId,outletId,sectionIds:[sectionId]});
  assert.equal(layout.tables.length,1);
  assert.deepEqual(layout.assignments,[{sectionId,waiterAccountId:waiterId}]);
  const waiterLayout=await repository.readAssignedLayout({tenantId,outletId,waiterAccountId:waiterId});
  assert.equal(waiterLayout.tables.length,1);
  const unassignedLayout=await repository.readAssignedLayout({tenantId,outletId,waiterAccountId:managerId});
  assert.equal(unassignedLayout.tables.length,0);
  assert.equal(await repository.canAccessServiceUnit({tenantId,outletId,waiterAccountId:waiterId,serviceUnitId:tableId}),true);
  const transactionScoped=await database.transaction(tx=>repository.canAccessServiceUnitInTransaction(
   {tenantId,outletId,waiterAccountId:waiterId,serviceUnitId:tableId},tx));
  assert.equal(transactionScoped,true);
  assert.equal(await repository.canAccessServiceUnit({tenantId,outletId,waiterAccountId:managerId,serviceUnitId:tableId}),false);
  const dashboard=new CompositeManagerDashboardRepository({
   database,floor:new PostgresFloorDashboardReadPort(),tables:new PostgresTablesDashboardReadPort(),
   orders:new PostgresOrderDashboardReadPort(),assistance:new PostgresAssistanceDashboardReadPort(),
   tasks:new PostgresWaiterTaskDashboardReadPort(),
  });
  const overview=await dashboard.readSnapshot({tenantId,outletId,capturedAt:new Date()});
  assert.deepEqual(overview.floor,{configuredTables:1,activeGuestSessions:1});
  assert.deepEqual(overview.orders,{submittedOrders:0,submittedLines:0,preparingLines:0,readyLines:0,servedLines:0});
  assert.deepEqual(overview.assistance,{open:0,acknowledged:0});
  assert.deepEqual(overview.waiterTasks,{open:0,confirmed:0});
  await assert.rejects(()=>repository.saveLayout({tenantId,outletId,actorAccountId:managerId,expectedLayoutVersion:2,
   sections:[section],areas:[area],tables:[{...position,x:120}],changedAt:new Date()}),{code:'CONFLICT_STATE'});
  const events=await database.query<{count:string}>(`SELECT count(*)::text AS count FROM floor_management_events
   WHERE tenant_id=$1 AND outlet_id=$2`,[tenantId,outletId]);
  assert.equal(Number(events.rows[0]?.count),2);
 }finally{await database.close();}
});
