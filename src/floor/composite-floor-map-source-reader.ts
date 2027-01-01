import type { Database, SqlExecutor } from '../infrastructure/postgres/database.ts';
import type { FloorMapSourceReader, FloorMapSourceSnapshot } from './floor-map.ts';

export interface FloorMapSourceScope {
 readonly tenantId:string;readonly outletId:string;readonly serviceUnitIds:readonly string[];
}
export interface FloorSessionReadPort {
 read(scope:FloorMapSourceScope,executor:SqlExecutor):Promise<FloorMapSourceSnapshot['sessions']>;
}
export interface FloorOrderLineReadPort {
 read(scope:FloorMapSourceScope,executor:SqlExecutor):Promise<FloorMapSourceSnapshot['orderLines']>;
}
export interface FloorAssistanceReadPort {
 read(scope:FloorMapSourceScope,executor:SqlExecutor):Promise<FloorMapSourceSnapshot['assistanceRequests']>;
}
/** Reads owner-module ports under one repeatable-read snapshot; no source table is queried here. */
export class CompositeFloorMapSourceReader implements FloorMapSourceReader {
 private readonly database:Database;
 private readonly sessions:FloorSessionReadPort;
 private readonly lines:FloorOrderLineReadPort;
 private readonly assistance:FloorAssistanceReadPort;
 constructor(input:{database:Database;sessions:FloorSessionReadPort;lines:FloorOrderLineReadPort;assistance:FloorAssistanceReadPort}){
  this.database=input.database;this.sessions=input.sessions;this.lines=input.lines;this.assistance=input.assistance;
 }
 async readSources(input:FloorMapSourceScope):Promise<FloorMapSourceSnapshot>{
  const scope=Object.freeze({...input,serviceUnitIds:Object.freeze([...input.serviceUnitIds])});
  if(scope.serviceUnitIds.length===0)return Object.freeze({sessions:Object.freeze([]),orderLines:Object.freeze([]),assistanceRequests:Object.freeze([])});
  return this.database.transaction(async executor=>{
   await executor.query('SET TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY');
   const [sessions,orderLines,assistanceRequests]=await Promise.all([
    this.sessions.read(scope,executor),this.lines.read(scope,executor),this.assistance.read(scope,executor),
   ]);
   return Object.freeze({sessions:Object.freeze([...sessions]),orderLines:Object.freeze([...orderLines]),
    assistanceRequests:Object.freeze([...assistanceRequests])});
  });
 }
}
