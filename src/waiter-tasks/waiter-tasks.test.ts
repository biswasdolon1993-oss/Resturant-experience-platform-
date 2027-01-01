import test from 'node:test';
import assert from 'node:assert/strict';
import { WaiterTaskService, type WaiterTaskRepository, type WaiterTask } from './waiter-tasks.ts';
import type { StaffContext } from '../shared-kernel/request-context.ts';
import { ApplicationError } from '../shared-kernel/errors.ts';
const waiter:StaffContext={actorType:'STAFF',accountId:'w1',tenantId:'t1',outletId:'o1',role:'waiter',
 permissions:['task:read','task:confirm','task:complete'],sessionId:'ss1',shiftId:null,
 verifiedAt:1,deviceVerification:'NOT_REQUIRED',networkVerification:'NOT_REQUIRED',contextVersion:1};
const initial:WaiterTask={taskId:'task1',tenantId:'t1',outletId:'o1',serviceUnitId:'u1',
 serviceUnitSessionId:'s1',sourceType:'ASSISTANCE_REQUEST',sourceId:'request1',taskType:'ASSISTANCE',
 status:'OPEN',createdAt:new Date('2026-01-01T00:00:00Z'),confirmedAt:null,confirmedByAccountId:null,
 completedAt:null,completedByAccountId:null};
class FakeRepo implements WaiterTaskRepository {
 row:WaiterTask=initial;
 async listOpen(i:Parameters<WaiterTaskRepository['listOpen']>[0]){
  return i.tenantId===this.row.tenantId&&i.outletId===this.row.outletId&&i.serviceUnitIds.includes(this.row.serviceUnitId)
   &&['OPEN','CONFIRMED'].includes(this.row.status)?[this.row]:[];
 }
 async find(i:Parameters<WaiterTaskRepository['find']>[0]){
  return i.tenantId===this.row.tenantId&&i.outletId===this.row.outletId&&i.taskId===this.row.taskId?this.row:null;
 }
 async transition(i:Parameters<WaiterTaskRepository['transition']>[0]){
  if(this.row.status!==i.expectedStatus)return null;
  this.row=i.nextStatus==='CONFIRMED'?{...this.row,status:'CONFIRMED',confirmedAt:i.occurredAt,confirmedByAccountId:i.actorAccountId}
   :{...this.row,status:'DONE',completedAt:i.occurredAt,completedByAccountId:i.actorAccountId};
  return this.row;
 }
}
function expectCode(p:Promise<unknown>,code:string){return assert.rejects(p,(e:unknown)=>{
 assert.ok(e instanceof ApplicationError);assert.equal(e.code,code);return true;});}
test('waiter sees only tasks within authorized service-unit scope',async()=>{
 const repo=new FakeRepo();const service=new WaiterTaskService(repo,async(_ctx,id)=>id==='u1');
 assert.equal((await service.listOpen(waiter,['u1','u2'])).length,1);
 assert.equal((await service.listOpen(waiter,['u2'])).length,0);
});
test('waiter must confirm before completing a task',async()=>{
 const repo=new FakeRepo();const service=new WaiterTaskService(repo,async()=>true,()=>new Date('2026-01-01T00:01:00Z'));
 await expectCode(service.complete(waiter,'task1'),'CONFLICT_STATE');
 const confirmed=await service.confirm(waiter,'task1');assert.equal(confirmed.status,'CONFIRMED');
 const completed=await service.complete(waiter,'task1');assert.equal(completed.status,'DONE');
 const repeated=await service.complete(waiter,'task1');assert.equal(repeated.status,'DONE');
});
test('task commands cannot cross tenant/outlet boundaries',async()=>{
 const repo=new FakeRepo();const service=new WaiterTaskService(repo,async()=>true);
 await expectCode(service.confirm({...waiter,tenantId:'foreign'},'task1'),'NOT_FOUND');
});
test('AI or a role without task permissions cannot operate tasks',async()=>{
 const repo=new FakeRepo();const service=new WaiterTaskService(repo,async()=>true);
 await expectCode(service.confirm({...waiter,permissions:[]},'task1'),'FORBIDDEN');
});
test('invalid task scope input is rejected',async()=>{
 const service=new WaiterTaskService(new FakeRepo(),async()=>true);
 await expectCode(service.listOpen(waiter,['u1','']), 'VALIDATION_FAILED');
});
