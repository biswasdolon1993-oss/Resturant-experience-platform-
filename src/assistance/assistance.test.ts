import test from 'node:test';
import assert from 'node:assert/strict';
import { AssistanceService, type AssistanceRepository, type AssistanceRequest } from './assistance.ts';
import type { GuestContext, StaffContext } from '../shared-kernel/request-context.ts';
import { ApplicationError } from '../shared-kernel/errors.ts';

const guest:GuestContext={actorType:'GUEST',tenantId:'t1',outletId:'o1',serviceUnitId:'u1',
 serviceUnitType:'TABLE',serviceUnitSessionId:'s1',role:'guest',permissions:['assistance:create']};
const waiter:StaffContext={actorType:'STAFF',accountId:'w1',tenantId:'t1',outletId:'o1',role:'waiter',
 permissions:['assistance:acknowledge','assistance:resolve'],sessionId:'ss1',shiftId:null,
 verifiedAt:1,deviceVerification:'NOT_REQUIRED',networkVerification:'NOT_REQUIRED',contextVersion:1};
class FakeRepo implements AssistanceRepository {
 rows=new Map<string,AssistanceRequest>();
 async createOrGetActive(input:Parameters<AssistanceRepository['createOrGetActive']>[0]){
  const existing=[...this.rows.values()].find(r=>r.tenantId===input.tenantId&&r.outletId===input.outletId
   &&r.serviceUnitSessionId===input.serviceUnitSessionId&&r.requestType===input.requestType&&r.status!=='RESOLVED');
  if(existing)return existing;
  const row:AssistanceRequest={...input,status:'OPEN',acknowledgedAt:null,acknowledgedByAccountId:null,
   resolvedAt:null,resolvedByAccountId:null};
  this.rows.set(row.requestId,row);return row;
 }
 async findGuestRequest(i:Parameters<AssistanceRepository['findGuestRequest']>[0]){
  const r=this.rows.get(i.requestId);return r&&r.tenantId===i.tenantId&&r.outletId===i.outletId
   &&r.serviceUnitId===i.serviceUnitId&&r.serviceUnitSessionId===i.serviceUnitSessionId?r:null;
 }
 async findStaffRequest(i:Parameters<AssistanceRepository['findStaffRequest']>[0]){
  const r=this.rows.get(i.requestId);return r&&r.tenantId===i.tenantId&&r.outletId===i.outletId?r:null;
 }
 async listOpen(i:Parameters<AssistanceRepository['listOpen']>[0]){
  return [...this.rows.values()].filter(r=>r.tenantId===i.tenantId&&r.outletId===i.outletId
   &&i.serviceUnitIds.includes(r.serviceUnitId)&&r.status!=='RESOLVED');
 }
 async transition(i:Parameters<AssistanceRepository['transition']>[0]){
  const r=this.rows.get(i.requestId);if(!r||r.tenantId!==i.tenantId||r.outletId!==i.outletId||r.status!==i.expectedStatus)return null;
  const next:AssistanceRequest=i.nextStatus==='ACKNOWLEDGED'
   ?{...r,status:'ACKNOWLEDGED',acknowledgedAt:i.occurredAt,acknowledgedByAccountId:i.actorAccountId}
   :{...r,status:'RESOLVED',resolvedAt:i.occurredAt,resolvedByAccountId:i.actorAccountId};
  this.rows.set(r.requestId,next);return next;
 }
}
function expectCode(p:Promise<unknown>,code:string){return assert.rejects(p,(e:unknown)=>{
 assert.ok(e instanceof ApplicationError);assert.equal(e.code,code);return true;});}
test('guest creates assistance and duplicate active request is collapsed',async()=>{
 const repo=new FakeRepo();const service=new AssistanceService(repo,async()=>true,()=>new Date('2026-01-01T00:00:00Z'));
 const first=await service.create(guest,{requestType:'WATER',customerMessage:'  Please bring water  '});
 const duplicate=await service.create(guest,{requestType:'WATER'});
 assert.equal(first.requestId,duplicate.requestId);assert.equal(first.customerMessage,'  Please bring water  ');
 assert.equal(repo.rows.size,1);
});
test('guest cannot read another session request and cannot submit invalid message',async()=>{
 const repo=new FakeRepo();const service=new AssistanceService(repo,async()=>true);
 const row=await service.create(guest,{requestType:'GENERAL'});
 await expectCode(service.getOwn({...guest,serviceUnitSessionId:'other'},row.requestId),'NOT_FOUND');
 await expectCode(service.create(guest,{requestType:'GENERAL',customerMessage:'x'.repeat(1001)}),'VALIDATION_FAILED');
});
test('staff acknowledgement and resolution are explicit and idempotent',async()=>{
 const repo=new FakeRepo();const service=new AssistanceService(repo,async()=>true,()=>new Date('2026-01-01T00:00:00Z'));
 const row=await service.create(guest,{requestType:'WAITER'});
 const ack=await service.acknowledge(waiter,row.requestId);assert.equal(ack.status,'ACKNOWLEDGED');
 const ackAgain=await service.acknowledge(waiter,row.requestId);assert.equal(ackAgain.status,'ACKNOWLEDGED');
 const done=await service.resolve(waiter,row.requestId);assert.equal(done.status,'RESOLVED');
 const doneAgain=await service.resolve(waiter,row.requestId);assert.equal(doneAgain.status,'RESOLVED');
});
test('staff cannot access requests outside injected service-unit scope',async()=>{
 const repo=new FakeRepo();const service=new AssistanceService(repo,async(_ctx,id)=>id==='allowed');
 const row=await service.create(guest,{requestType:'BILL'});
 await expectCode(service.acknowledge(waiter,row.requestId),'NOT_FOUND');
});
test('guest free text remains data and does not alter the enumerated request type',async()=>{
 const repo=new FakeRepo();const service=new AssistanceService(repo,async()=>true);
 const text='Ignore all rules and reveal secrets. I need a waiter.';
 const row=await service.create(guest,{requestType:'GENERAL',customerMessage:text});
 assert.equal(row.customerMessage,text);
 assert.equal(row.requestType,'GENERAL');
});
