import { z } from 'zod';
import type { FastifyInstance } from 'fastify';
import type { ApiDependencies } from '../composition/dependencies.ts';
import type { ApiEnvironment } from '../config/environment.ts';
import { ApplicationError } from '../../../src/shared-kernel/errors.ts';
import { validateRequest } from '../plugins/validation.ts';
import { validateStaffCsrf, withStaffContext } from '../plugins/staff-context.ts';

const ticketParams=z.object({ticketId:z.string().uuid()}).strict();
const assignmentParams=z.object({stationId:z.string().uuid()}).strict();
const assignmentBody=z.object({staffAccountIds:z.array(z.string().uuid()).max(100)}).strict();
interface TicketRow {ticket_id:string;order_id:string;station_id:string;status:string;queued_at:Date|string;started_at:Date|string|null;ready_at:Date|string|null;created_at:Date|string;updated_at:Date|string;}
interface ItemRow {ticket_id:string;ticket_item_id:string;line_id:string;quantity:number;customer_instructions:string;item_snapshot:unknown;}
const iso=(value:Date|string|null)=>value===null?null:(value instanceof Date?value:new Date(value)).toISOString();

export async function registerKitchenRoutes(app:FastifyInstance,dependencies:ApiDependencies,
  environment:Pick<ApiEnvironment,'staffWebOrigins'>):Promise<void>{
  app.get('/api/v1/kitchen/tickets',async request=>{
    if(!dependencies.database||!dependencies.kitchenAssignments) throw new ApplicationError('INTERNAL','Kitchen operations are unavailable.');
    return withStaffContext(request,dependencies,async context=>{
      if(!context.permissions.includes('ticket:read:station')) throw new ApplicationError('FORBIDDEN','Kitchen ticket permission is required.');
      let stationIds:readonly string[];
      if(context.role==='manager'||context.role==='owner'){
        const result=await dependencies.database!.query(
          `SELECT station_id FROM kitchen_stations WHERE tenant_id=$1 AND outlet_id=$2 AND active=TRUE ORDER BY station_id`,
          [context.tenantId,context.outletId]);
        stationIds=result.rows.map(row=>row.station_id);
      }else{
        stationIds=await dependencies.kitchenAssignments!.listForStaff({
          tenantId:context.tenantId,outletId:context.outletId,staffAccountId:context.accountId});
      }
      if(stationIds.length===0) return [];
      const ticketsResult=await dependencies.database!.query(
        `SELECT ticket_id,order_id,station_id,status,queued_at,started_at,ready_at,created_at,updated_at
         FROM kitchen_tickets
         WHERE tenant_id=$1 AND outlet_id=$2 AND station_id=ANY($3::uuid[])
           AND status IN ('QUEUED','IN_PREPARATION','READY')
         ORDER BY queued_at ASC,ticket_id ASC`,
        [context.tenantId,context.outletId,[...stationIds]]);
      const tickets=ticketsResult.rows as unknown as TicketRow[];
      const ids=tickets.map(ticket=>ticket.ticket_id);
      const itemsResult: {rows: unknown[]} = ids.length>0
        ? await dependencies.database!.query(
          `SELECT ticket_id,ticket_item_id,line_id,quantity,customer_instructions,item_snapshot
           FROM kitchen_ticket_items
           WHERE tenant_id=$1 AND outlet_id=$2 AND ticket_id=ANY($3::uuid[])
           ORDER BY ticket_id,ticket_item_id`,
          [context.tenantId,context.outletId,ids])
        : {rows: []};
      const items=itemsResult.rows as ItemRow[];
      return tickets.map(ticket=>({
        ticketId:ticket.ticket_id,orderId:ticket.order_id,stationId:ticket.station_id,status:ticket.status,
        queuedAt:iso(ticket.queued_at),startedAt:iso(ticket.started_at),readyAt:iso(ticket.ready_at),
        items:items.filter(item=>item.ticket_id===ticket.ticket_id).map(item=>({
          ticketItemId:item.ticket_item_id,lineId:item.line_id,quantity:item.quantity,
          customerInstructions:item.customer_instructions,itemSnapshot:item.item_snapshot,
        })),
      }));
    });
  });

  for(const action of ['start','ready'] as const){
    app.post('/api/v1/kitchen/tickets/:ticketId/'+action,async(request,reply)=>{
      if(!dependencies.database||!dependencies.kitchenTickets||!dependencies.kitchenAssignments){
        return reply.code(503).send({code:'UNAVAILABLE',message:'Kitchen operations are unavailable.'});
      }
      if(!validateStaffCsrf(request,environment.staffWebOrigins)) return reply.code(403).send({code:'FORBIDDEN',message:'Request could not be verified.'});
      const params=validateRequest(ticketParams,request.params);
      return withStaffContext(request,dependencies,async context=>{
        const result=await dependencies.database!.transaction(transaction=>
          dependencies.kitchenTickets!.transitionStatus(transaction,{
            context,ticketId:params.ticketId,nextStatus:action==='start'?'IN_PREPARATION':'READY',
            occurredAt:new Date().toISOString(),
            authorizeStation:async(tx,actor,stationId)=>{
              if((actor.role==='manager'||actor.role==='owner')&&actor.permissions.includes('ticket:status:update:station')) return true;
              return dependencies.kitchenAssignments!.canAccessInTransaction({
                tenantId:actor.tenantId,outletId:actor.outletId,staffAccountId:actor.accountId,stationId,
              },tx);
            },
          }));
        return result;
      });
    });
  }

  app.put('/api/v1/manager/kitchen/stations/:stationId/assignments',async(request,reply)=>{
    if(!dependencies.kitchenAssignments) return reply.code(503).send({code:'UNAVAILABLE',message:'Kitchen assignments are unavailable.'});
    if(!validateStaffCsrf(request,environment.staffWebOrigins)) return reply.code(403).send({code:'FORBIDDEN',message:'Request could not be verified.'});
    const params=validateRequest(assignmentParams,request.params);
    const body=validateRequest(assignmentBody,request.body);
    return withStaffContext(request,dependencies,async context=>{
      if(!['manager','owner'].includes(context.role)||!context.permissions.includes('staff:manage:staff')){
        throw new ApplicationError('FORBIDDEN','Manager permission is required to assign kitchen stations.');
      }
      await dependencies.kitchenAssignments!.replaceForStation({
        tenantId:context.tenantId,outletId:context.outletId,stationId:params.stationId,
        actorAccountId:context.accountId,staffAccountIds:body.staffAccountIds,changedAt:new Date(),
      });
      return {updated:true};
    });
  });
}
