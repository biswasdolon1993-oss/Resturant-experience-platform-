import type { StaffContext } from '../shared-kernel/request-context.ts';
import { ApplicationError } from '../shared-kernel/errors.ts';
import type { FloorService, FloorTablePosition, FloorSection, FloorArea, FloorSectionWaiterAssignment } from './floor.ts';

export type FloorDisplayStatus =
 | 'ASSISTANCE' | 'ORDER_PENDING_SERVICE' | 'FOOD_SERVED'
 | 'SESSION_NO_ORDER' | 'NO_ACTIVE_SESSION';
export type FloorOrderLineStatus =
 | 'SUBMITTED' | 'IN_PREPARATION' | 'READY' | 'SERVED' | 'CANCELLED';
export type FloorAssistanceStatus = 'OPEN' | 'ACKNOWLEDGED';
export interface FloorMapSourceSnapshot {
 readonly sessions:readonly {readonly serviceUnitId:string;readonly active:boolean}[];
 readonly orderLines:readonly {
  readonly serviceUnitId:string;readonly lineId:string;readonly status:FloorOrderLineStatus;
 }[];
 readonly assistanceRequests:readonly {
  readonly serviceUnitId:string;readonly requestId:string;
  readonly requestType:'WAITER'|'WATER'|'BILL'|'GENERAL';
  readonly status:FloorAssistanceStatus;readonly createdAt:Date;
 }[];
}
export interface FloorMapSourceReader {
 readSources(input:{
  readonly tenantId:string;readonly outletId:string;readonly serviceUnitIds:readonly string[];
 }):Promise<FloorMapSourceSnapshot>;
}
export interface FloorMapTable {
 readonly position:FloorTablePosition;
 readonly displayStatus:FloorDisplayStatus;
 readonly activeGuestSession:boolean;
 readonly orderLines:readonly {readonly lineId:string;readonly status:FloorOrderLineStatus}[];
 readonly lineCounts:Readonly<Record<FloorOrderLineStatus,number>>;
 readonly assistance:readonly {
  readonly requestId:string;readonly requestType:'WAITER'|'WATER'|'BILL'|'GENERAL';
  readonly status:FloorAssistanceStatus;readonly createdAt:Date;
 }[];
}
export interface FloorMapSnapshot {
 readonly layoutVersion:number;
 readonly assignmentVersion:number;
 readonly capturedAt:Date;
 readonly sections:readonly FloorSection[];
 readonly areas:readonly FloorArea[];
 readonly assignments:readonly FloorSectionWaiterAssignment[];
 readonly tables:readonly FloorMapTable[];
}
const LINE_STATUSES:readonly FloorOrderLineStatus[]=
 ['SUBMITTED','IN_PREPARATION','READY','SERVED','CANCELLED'];
const ASSISTANCE_TYPES= ['WAITER','WATER','BILL','GENERAL'] as const;
function validateSources(snapshot:FloorMapSourceSnapshot):void{
 if(!snapshot||!Array.isArray(snapshot.sessions)||!Array.isArray(snapshot.orderLines)
  ||!Array.isArray(snapshot.assistanceRequests))throw new ApplicationError('INTERNAL','Floor source snapshot is invalid.');
 for(const session of snapshot.sessions){
  if(typeof session.serviceUnitId!=='string'||typeof session.active!=='boolean')
   throw new ApplicationError('INTERNAL','Floor session source is invalid.');
 }
 for(const line of snapshot.orderLines){
  if(typeof line.serviceUnitId!=='string'||typeof line.lineId!=='string'
   ||!LINE_STATUSES.includes(line.status))throw new ApplicationError('INTERNAL','Floor order-line source is invalid.');
 }
 for(const request of snapshot.assistanceRequests){
  if(typeof request.serviceUnitId!=='string'||typeof request.requestId!=='string'
   ||!ASSISTANCE_TYPES.includes(request.requestType)||!['OPEN','ACKNOWLEDGED'].includes(request.status)
   ||!(request.createdAt instanceof Date)||!Number.isFinite(request.createdAt.getTime()))
   throw new ApplicationError('INTERNAL','Floor assistance source is invalid.');
 }
}
function countLines(lines:FloorMapSourceSnapshot['orderLines'],serviceUnitId:string){
 const counts:Record<FloorOrderLineStatus,number>={
  SUBMITTED:0,IN_PREPARATION:0,READY:0,SERVED:0,CANCELLED:0,
 };
 for(const line of lines)if(line.serviceUnitId===serviceUnitId)counts[line.status]++;
 return counts;
}
function displayStatus(active:boolean,lines:FloorMapSourceSnapshot['orderLines'],assistance:FloorMapSourceSnapshot['assistanceRequests'],id:string):FloorDisplayStatus{
 if(assistance.some(r=>r.serviceUnitId===id))return 'ASSISTANCE';
 const current=lines.filter(line=>line.serviceUnitId===id&&line.status!=='CANCELLED');
 if(current.some(line=>line.status==='SUBMITTED'||line.status==='IN_PREPARATION'||line.status==='READY'))return 'ORDER_PENDING_SERVICE';
 if(current.length>0&&current.every(line=>line.status==='SERVED'))return 'FOOD_SERVED';
 return active?'SESSION_NO_ORDER':'NO_ACTIVE_SESSION';
}
/** Read-only floor map. Display state is derived and is never written back as authority. */
export class FloorMapReadService {
 private readonly floor:FloorService;
 private readonly sources:FloorMapSourceReader;
 private readonly now:()=>Date;
 constructor(floor:FloorService,sources:FloorMapSourceReader,now:()=>Date=()=>new Date()){
  this.floor=floor;this.sources=sources;this.now=now;
 }
 async read(context:StaffContext):Promise<FloorMapSnapshot>{
  const layout=await this.floor.getLayout(context);
  const ids=layout.tables.map(t=>t.serviceUnitId);
  const sources=await this.sources.readSources({
   tenantId:context.tenantId,outletId:context.outletId,serviceUnitIds:Object.freeze(ids),
  });
  validateSources(sources);
  const allowed=new Set(ids);
  const sessions=new Map<string,boolean>(sources.sessions.filter(s=>allowed.has(s.serviceUnitId)).map(s=>[s.serviceUnitId,s.active] as const));
  const lines=sources.orderLines.filter(l=>allowed.has(l.serviceUnitId));
  const requests=sources.assistanceRequests.filter(r=>allowed.has(r.serviceUnitId)
   &&(r.status==='OPEN'||r.status==='ACKNOWLEDGED'));
  const tables=layout.tables.map(position=>{
   const id=position.serviceUnitId;
   const tableLines=lines.filter(l=>l.serviceUnitId===id);
   const tableAssistance=requests.filter(r=>r.serviceUnitId===id)
    .map(r=>Object.freeze({...r,createdAt:new Date(r.createdAt.getTime())}));
   const counts=countLines(lines,id);
   return Object.freeze({
    position,displayStatus:displayStatus(sessions.get(id)===true,lines,requests,id),
    activeGuestSession:sessions.get(id)===true,
    orderLines:Object.freeze(tableLines.map(l=>Object.freeze({lineId:l.lineId,status:l.status}))),
    lineCounts:Object.freeze(counts),assistance:Object.freeze(tableAssistance),
   });
  });
  const capturedAt=this.now();
  if(!(capturedAt instanceof Date)||!Number.isFinite(capturedAt.getTime()))
   throw new ApplicationError('INTERNAL','Floor map capture time is invalid.');
  return Object.freeze({
   layoutVersion:layout.layoutVersion,assignmentVersion:layout.assignmentVersion,
   capturedAt:new Date(capturedAt.getTime()),sections:layout.sections,areas:layout.areas,
   assignments:layout.assignments,tables:Object.freeze(tables),
  });
 }
}
