import test from 'node:test';
import assert from 'node:assert/strict';
import { CompositeManagerDashboardRepository } from './composite-manager-dashboard-repository.ts';
import type { Database, SqlExecutor } from '../infrastructure/postgres/database.ts';

test('manager dashboard composes all module read ports in one read-only repeatable snapshot',async()=>{
 const calls:string[]=[];
 const executor:SqlExecutor={query:async(sql)=>{calls.push(sql);return {rows:[],rowCount:0,command:'SET'} as never;}};
 const database={
  transaction:async<T>(work:(tx:SqlExecutor)=>Promise<T>)=>work(executor),
  query:async()=>{throw new Error('direct database query not expected');},
  close:async()=>{},
 } as unknown as Database;
 const scope={tenantId:'tenant',outletId:'outlet'};
 const repo=new CompositeManagerDashboardRepository({
  database,
  floor:{readCounts:async(s)=>{assert.deepEqual(s,scope);return {configuredTables:7};}},
  tables:{readCounts:async(s)=>{assert.deepEqual(s,scope);return {activeGuestSessions:2};}},
  orders:{readCounts:async(s)=>{assert.deepEqual(s,scope);return {submittedOrders:5,submittedLines:1,preparingLines:2,readyLines:1,servedLines:3};}},
  assistance:{readCounts:async(s)=>{assert.deepEqual(s,scope);return {open:1,acknowledged:2};}},
  tasks:{readCounts:async(s)=>{assert.deepEqual(s,scope);return {open:4,confirmed:1};}},
 });
 const result=await repo.readSnapshot({...scope,capturedAt:new Date('2026-12-29T00:00:00Z')});
 assert.equal(calls[0],'SET TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY');
 assert.deepEqual(result.floor,{configuredTables:7,activeGuestSessions:2});
 assert.deepEqual(result.orders,{submittedOrders:5,submittedLines:1,preparingLines:2,readyLines:1,servedLines:3});
 assert.deepEqual(result.assistance,{open:1,acknowledged:2});
 assert.deepEqual(result.waiterTasks,{open:4,confirmed:1});
});
