import test from 'node:test';
import assert from 'node:assert/strict';
import { FloorService, type FloorRepository, type FloorLayout } from './floor.ts';
import type { StaffContext } from '../shared-kernel/request-context.ts';

const ids = {
 tenant:'11111111-1111-4111-8111-111111111111',
 outlet:'22222222-2222-4222-8222-222222222222',
 waiter:'33333333-3333-4333-8333-333333333333',
 manager:'44444444-4444-4444-8444-444444444444',
 section:'55555555-5555-4555-8555-555555555555',
 area:'66666666-6666-4666-8666-666666666666',
 table:'77777777-7777-4777-8777-777777777777',
};
function context(role:'waiter'|'manager'|'owner', permissions:StaffContext['permissions']):StaffContext {
 return {actorType:'STAFF',accountId:role==='waiter'?ids.waiter:ids.manager,tenantId:ids.tenant,outletId:ids.outlet,
  role,permissions,sessionId:'session',shiftId:'shift',verifiedAt:1,deviceVerification:'NOT_REQUIRED',
  networkVerification:'NOT_REQUIRED',contextVersion:1};
}
const empty:FloorLayout={layoutVersion:1,assignmentVersion:1,sections:[],areas:[],tables:[],assignments:[]};
function fake(overrides:Partial<FloorRepository>={}):FloorRepository {
 return {
  readLayout:async()=>empty,readAssignedLayout:async()=>empty,saveLayout:async()=>empty,
  replaceSectionWaiters:async()=>2,canAccessServiceUnit:async()=>true,canAccessServiceUnitInTransaction:async()=>true,...overrides,
 };
}
test('manager reads complete outlet floor layout',async()=>{
 let scope:readonly string[]|null|undefined;
 const service=new FloorService(fake({readLayout:async(input)=>{scope=input.sectionIds;return empty;}}));
 await service.getLayout(context('manager',['floor:read:all']));
 assert.equal(scope,null);
});
test('waiter layout reads use the verified waiter assignment scope',async()=>{
 let scope:unknown;
 const service=new FloorService(fake({readAssignedLayout:async(input)=>{scope=input;return empty;}}));
 await service.getLayout(context('waiter',['floor:read:assigned']));
 assert.deepEqual(scope,{tenantId:ids.tenant,outletId:ids.outlet,waiterAccountId:ids.waiter});
});
test('waiter cannot request manager-wide layout',async()=>{
 const service=new FloorService(fake());
 await assert.rejects(()=>service.getLayout(context('waiter',['floor:read:all'])),{code:'FORBIDDEN'});
});
test('only manager or owner can save layout',async()=>{
 const service=new FloorService(fake());
 await assert.rejects(()=>service.saveLayout(context('waiter',['floor:layout:write']),{
  expectedLayoutVersion:1,sections:[],areas:[],tables:[]}),{code:'FORBIDDEN'});
});
test('layout validation rejects table positions outside declared areas',async()=>{
 const service=new FloorService(fake());
 await assert.rejects(()=>service.saveLayout(context('manager',['floor:layout:write']),{
  expectedLayoutVersion:1,sections:[{sectionId:ids.section,name:'Main',sortOrder:0,active:true}],
  areas:[],tables:[{serviceUnitId:ids.table,areaId:ids.area,x:0,y:0,width:800,height:800,rotationDegrees:0,sortOrder:0}],
 }),{code:'VALIDATION_FAILED'});
});
test('layout save passes expected version and tenant/outlet from verified context',async()=>{
 let received:unknown;
 const service=new FloorService(fake({saveLayout:async(input)=>{received=input;return empty;}}));
 await service.saveLayout(context('manager',['floor:layout:write']),{
  expectedLayoutVersion:4,sections:[],areas:[],tables:[]});
 assert.equal((received as {expectedLayoutVersion:number}).expectedLayoutVersion,4);
 assert.equal((received as {tenantId:string}).tenantId,ids.tenant);
});
test('stale layout version returns conflict',async()=>{
 const service=new FloorService(fake({saveLayout:async()=>null}));
 await assert.rejects(()=>service.saveLayout(context('manager',['floor:layout:write']),{
  expectedLayoutVersion:1,sections:[],areas:[],tables:[]}),{code:'CONFLICT_STATE'});
});
test('waiter section assignments are replaced only by manager and deduplicated',async()=>{
 let received:unknown;
 const service=new FloorService(fake({replaceSectionWaiters:async(input)=>{received=input;return 3;}}));
 const count=await service.replaceSectionWaiters(context('manager',['floor:assignment:write']),{
  sectionId:ids.section,expectedAssignmentVersion:2,waiterAccountIds:[ids.waiter,ids.waiter],
 });
 assert.equal(count,3);
 assert.deepEqual((received as {waiterAccountIds:string[]}).waiterAccountIds,[ids.waiter]);
});
test('floor scope authorization fails closed for unassigned waiter tables',async()=>{
 const service=new FloorService(fake({canAccessServiceUnit:async()=>false}));
 assert.equal(await service.canAccessServiceUnit(context('waiter',['floor:read:assigned']),ids.table),false);
});
test('manager scope authorization requires floor read all permission',async()=>{
 const service=new FloorService(fake());
 assert.equal(await service.canAccessServiceUnit(context('manager',[]),ids.table),false);
});

test('layout validation rejects canvas geometry that extends beyond bounds',async()=>{
 const service=new FloorService(fake());
 await assert.rejects(()=>service.saveLayout(context('manager',['floor:layout:write']),{
  expectedLayoutVersion:1,
  sections:[{sectionId:ids.section,name:'Main',sortOrder:0,active:true}],
  areas:[{areaId:ids.area,sectionId:ids.section,name:'Dining',levelName:'MAIN',sortOrder:0,active:true}],
  tables:[{serviceUnitId:ids.table,areaId:ids.area,x:9500,y:0,width:800,height:800,rotationDegrees:0,sortOrder:0}],
 }),{code:'VALIDATION_FAILED'});
});
test('transaction-scoped waiter authorization passes the transaction to the repository',async()=>{
 let received:unknown;
 const transaction={query:async()=>({rows:[]})};
 const service=new FloorService(fake({canAccessServiceUnitInTransaction:async(input,tx)=>{
  received={input,tx};return true;
 }}));
 assert.equal(await service.canAccessServiceUnitInTransaction(context('waiter',['floor:read:assigned']),ids.table,transaction),true);
 assert.equal((received as {tx:unknown}).tx,transaction);
});
