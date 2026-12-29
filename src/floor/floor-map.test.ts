import test from 'node:test';
import assert from 'node:assert/strict';
import { FloorMapReadService, type FloorMapSourceReader } from './floor-map.ts';
import { FloorService, type FloorRepository, type FloorLayout } from './floor.ts';
import type { StaffContext } from '../shared-kernel/request-context.ts';
const context:StaffContext={actorType:'STAFF',accountId:'manager',tenantId:'tenant',outletId:'outlet',
 role:'manager',permissions:['floor:read:all'],sessionId:'session',shiftId:null,verifiedAt:1,
 deviceVerification:'NOT_REQUIRED',networkVerification:'NOT_REQUIRED',contextVersion:1};
const layout:FloorLayout={layoutVersion:3,assignmentVersion:2,
 sections:[],areas:[],assignments:[],tables:[{serviceUnitId:'table-1',areaId:'area-1',x:0,y:0,width:800,height:800,rotationDegrees:0,sortOrder:0}]};
const floorRepo:FloorRepository={
 readLayout:async()=>layout,readAssignedLayout:async()=>layout,saveLayout:async()=>null,
 replaceSectionWaiters:async()=>null,canAccessServiceUnit:async()=>false,canAccessServiceUnitInTransaction:async()=>false,
};
const empty:FloorMapSourceReader={readSources:async()=>({sessions:[],orderLines:[],assistanceRequests:[]})};
const read=(sources:FloorMapSourceReader)=>new FloorMapReadService(new FloorService(floorRepo),sources,()=>new Date('2026-12-29T00:00:00Z'));
test('floor status distinguishes active session without order from no session',async()=>{
 const active=await read({readSources:async()=>({sessions:[{serviceUnitId:'table-1',active:true}],orderLines:[],assistanceRequests:[]})}).read(context);
 const idle=await read(empty).read(context);
 assert.equal(active.tables[0].displayStatus,'SESSION_NO_ORDER');
 assert.equal(idle.tables[0].displayStatus,'NO_ACTIVE_SESSION');
});
test('assistance has highest precedence and is visible even without an active session',async()=>{
 const result=await read({readSources:async()=>({sessions:[],orderLines:[{serviceUnitId:'table-1',lineId:'line',status:'SERVED'}],
  assistanceRequests:[{serviceUnitId:'table-1',requestId:'request',requestType:'WATER',status:'OPEN',createdAt:new Date()}]})}).read(context);
 assert.equal(result.tables[0].displayStatus,'ASSISTANCE');
 assert.equal(result.tables[0].activeGuestSession,false);
 assert.equal(result.tables[0].assistance.length,1);
});
test('pending lines take precedence over served lines on a partially served table',async()=>{
 const result=await read({readSources:async()=>({sessions:[],orderLines:[
  {serviceUnitId:'table-1',lineId:'served',status:'SERVED'},
  {serviceUnitId:'table-1',lineId:'ready',status:'READY'}],assistanceRequests:[]})}).read(context);
 assert.equal(result.tables[0].displayStatus,'ORDER_PENDING_SERVICE');
});
test('food served requires at least one non-cancelled line and every such line served',async()=>{
 const served=await read({readSources:async()=>({sessions:[],orderLines:[
  {serviceUnitId:'table-1',lineId:'served',status:'SERVED'},
  {serviceUnitId:'table-1',lineId:'cancelled',status:'CANCELLED'}],assistanceRequests:[]})}).read(context);
 const cancelledOnly=await read({readSources:async()=>({sessions:[],orderLines:[
  {serviceUnitId:'table-1',lineId:'cancelled',status:'CANCELLED'}],assistanceRequests:[]})}).read(context);
 assert.equal(served.tables[0].displayStatus,'FOOD_SERVED');
 assert.equal(cancelledOnly.tables[0].displayStatus,'NO_ACTIVE_SESSION');
});
test('floor map excludes free text and source records for out-of-scope tables',async()=>{
 const result=await read({readSources:async()=>({sessions:[],orderLines:[],
  assistanceRequests:[{serviceUnitId:'other-table',requestId:'secret',requestType:'GENERAL',status:'OPEN',createdAt:new Date()}]})}).read(context);
 assert.deepEqual(result.tables[0].assistance,[]);
 assert.equal('customerMessage' in result.tables[0],false);
});
