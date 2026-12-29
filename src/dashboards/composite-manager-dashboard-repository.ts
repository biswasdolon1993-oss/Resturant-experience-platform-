import type {
 ManagerDashboardReadRepository, ManagerDashboardSnapshot,
} from './manager-dashboard.ts';

export interface DashboardOutletScope { readonly tenantId:string; readonly outletId:string; }
export interface FloorDashboardReadPort {
 readCounts(scope:DashboardOutletScope):Promise<ManagerDashboardSnapshot['floor']>;
}
export interface OrderDashboardReadPort {
 readCounts(scope:DashboardOutletScope):Promise<ManagerDashboardSnapshot['orders']>;
}
export interface AssistanceDashboardReadPort {
 readCounts(scope:DashboardOutletScope):Promise<ManagerDashboardSnapshot['assistance']>;
}
export interface WaiterTaskDashboardReadPort {
 readCounts(scope:DashboardOutletScope):Promise<ManagerDashboardSnapshot['waiterTasks']>;
}
/**
 * Composes module-owned read interfaces. This layer deliberately contains no SQL
 * and cannot mutate operational state or reach across module table boundaries.
 */
export class CompositeManagerDashboardRepository implements ManagerDashboardReadRepository {
 private readonly floor:FloorDashboardReadPort;
 private readonly orders:OrderDashboardReadPort;
 private readonly assistance:AssistanceDashboardReadPort;
 private readonly tasks:WaiterTaskDashboardReadPort;
 constructor(input:{
  floor:FloorDashboardReadPort;orders:OrderDashboardReadPort;
  assistance:AssistanceDashboardReadPort;tasks:WaiterTaskDashboardReadPort;
 }){
  this.floor=input.floor;this.orders=input.orders;this.assistance=input.assistance;this.tasks=input.tasks;
 }
 async readSnapshot(input:{tenantId:string;outletId:string;capturedAt:Date}):Promise<ManagerDashboardSnapshot>{
  const scope=Object.freeze({tenantId:input.tenantId,outletId:input.outletId});
  const [floor,orders,assistance,waiterTasks]=await Promise.all([
   this.floor.readCounts(scope),this.orders.readCounts(scope),
   this.assistance.readCounts(scope),this.tasks.readCounts(scope),
  ]);
  return Object.freeze({
   capturedAt:new Date(input.capturedAt.getTime()),
   floor:Object.freeze({...floor}),orders:Object.freeze({...orders}),
   assistance:Object.freeze({...assistance}),waiterTasks:Object.freeze({...waiterTasks}),
  });
 }
}
