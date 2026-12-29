import test from 'node:test';
import assert from 'node:assert/strict';
import { ManagerDashboardService, type ManagerDashboardReadRepository, type ManagerDashboardSnapshot } from './manager-dashboard.ts';
import type { StaffContext } from '../shared-kernel/request-context.ts';

const snapshot:ManagerDashboardSnapshot={
 capturedAt:new Date('2026-12-29T00:00:00.000Z'),
 floor:{activeGuestSessions:2,configuredTables:8},
 orders:{activeSessionOrders:3,submittedLines:2,preparingLines:1,readyLines:1,servedLines:4},
 assistance:{open:1,acknowledged:2},waiterTasks:{open:3,confirmed:1},
};
function context(role:'waiter'|'manager'|'owner',permissions:StaffContext['permissions']):StaffContext{
 return {actorType:'STAFF',accountId:'actor',tenantId:'tenant',outletId:'outlet',role,permissions,
 sessionId:'session',shiftId:null,verifiedAt:1,deviceVerification:'NOT_REQUIRED',
 networkVerification:'NOT_REQUIRED',contextVersion:1};
}
test('manager dashboard reads an outlet-scoped snapshot',async()=>{
 let scope:unknown;
 const repository:ManagerDashboardReadRepository={readSnapshot:async(input)=>{scope=input;return snapshot;}};
 const service=new ManagerDashboardService(repository,()=>new Date('2026-12-29T00:00:00.000Z'));
 assert.equal(await service.read(context('manager',['dashboard:read'])),snapshot);
 assert.deepEqual(scope,{tenantId:'tenant',outletId:'outlet',capturedAt:new Date('2026-12-29T00:00:00.000Z')});
});
test('waiter cannot read manager dashboard',async()=>{
 const service=new ManagerDashboardService({readSnapshot:async()=>snapshot});
 await assert.rejects(()=>service.read(context('waiter',['dashboard:read'])),{code:'FORBIDDEN'});
});
test('manager without dashboard permission is denied',async()=>{
 const service=new ManagerDashboardService({readSnapshot:async()=>snapshot});
 await assert.rejects(()=>service.read(context('manager',[])),{code:'FORBIDDEN'});
});
test('invalid dashboard capture time fails closed',async()=>{
 const service=new ManagerDashboardService({readSnapshot:async()=>snapshot},()=>new Date(NaN));
 await assert.rejects(()=>service.read(context('owner',['dashboard:read'])),{code:'INTERNAL'});
});
