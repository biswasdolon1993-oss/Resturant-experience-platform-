import type { SqlExecutor, Database } from '../infrastructure/postgres/database.ts';
import type { ManagerDashboardReadRepository, ManagerDashboardSnapshot } from './manager-dashboard.ts';

export interface DashboardOutletScope { readonly tenantId:string; readonly outletId:string; }
export interface FloorDashboardReadPort {
 readCounts(scope:DashboardOutletScope, executor:SqlExecutor):Promise<{readonly configuredTables:number}>;
}
export interface TablesDashboardReadPort {
 readCounts(scope:DashboardOutletScope, executor:SqlExecutor):Promise<{readonly activeGuestSessions:number}>;
}
export interface OrderDashboardReadPort {
 readCounts(scope:DashboardOutletScope, executor:SqlExecutor):Promise<ManagerDashboardSnapshot['orders']>;
}
export interface AssistanceDashboardReadPort {
 readCounts(scope:DashboardOutletScope, executor:SqlExecutor):Promise<ManagerDashboardSnapshot['assistance']>;
}
export interface WaiterTaskDashboardReadPort {
 readCounts(scope:DashboardOutletScope, executor:SqlExecutor):Promise<ManagerDashboardSnapshot['waiterTasks']>;
}
/**
 * Composes owner-module read ports under one repeatable-read, read-only snapshot.
 * This layer contains no SQL and has no operational write path.
 */
export class CompositeManagerDashboardRepository implements ManagerDashboardReadRepository {
 private readonly database:Database;
 private readonly floor:FloorDashboardReadPort;
 private readonly tables:TablesDashboardReadPort;
 private readonly orders:OrderDashboardReadPort;
 private readonly assistance:AssistanceDashboardReadPort;
 private readonly tasks:WaiterTaskDashboardReadPort;
 constructor(input:{
  database:Database;floor:FloorDashboardReadPort;tables:TablesDashboardReadPort;
  orders:OrderDashboardReadPort;assistance:AssistanceDashboardReadPort;tasks:WaiterTaskDashboardReadPort;
 }){
  this.database=input.database;this.floor=input.floor;this.tables=input.tables;
  this.orders=input.orders;this.assistance=input.assistance;this.tasks=input.tasks;
 }
 async readSnapshot(input:{tenantId:string;outletId:string;capturedAt:Date}):Promise<ManagerDashboardSnapshot>{
  const scope=Object.freeze({tenantId:input.tenantId,outletId:input.outletId});
  return this.database.transaction(async executor=>{
   await executor.query('SET TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY');
   const [floor,tables,orders,assistance,waiterTasks]=await Promise.all([
    this.floor.readCounts(scope,executor),this.tables.readCounts(scope,executor),
    this.orders.readCounts(scope,executor),this.assistance.readCounts(scope,executor),
    this.tasks.readCounts(scope,executor),
   ]);
   return Object.freeze({
    capturedAt:new Date(input.capturedAt.getTime()),
    floor:Object.freeze({configuredTables:floor.configuredTables,activeGuestSessions:tables.activeGuestSessions}),
    orders:Object.freeze({...orders}),assistance:Object.freeze({...assistance}),
    waiterTasks:Object.freeze({...waiterTasks}),
   });
  });
 }
}
