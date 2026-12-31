import { z } from 'zod';
import type { FastifyInstance } from 'fastify';
import type { ApiDependencies } from '../composition/dependencies.ts';
import type { ApiEnvironment } from '../config/environment.ts';
import { validateRequest } from '../plugins/validation.ts';
import { validateStaffCsrf, withStaffContext } from '../plugins/staff-context.ts';
import type { CustomerOrder } from '../../../src/ordering/ordering.ts';

const taskParams=z.object({taskId:z.string().uuid()}).strict();
function taskResponse(value:{taskId:string;serviceUnitId:string;sourceId:string;taskType:string;status:string;createdAt:Date;confirmedAt:Date|null;completedAt:Date|null}){
  return {taskId:value.taskId,serviceUnitId:value.serviceUnitId,sourceId:value.sourceId,taskType:value.taskType,
    status:value.status,createdAt:value.createdAt.toISOString(),confirmedAt:value.confirmedAt?.toISOString()??null,
    completedAt:value.completedAt?.toISOString()??null};
}

export async function registerWaiterRoutes(app:FastifyInstance,dependencies:ApiDependencies,
  environment:Pick<ApiEnvironment,'staffWebOrigins'>):Promise<void>{
  app.get('/api/v1/waiter/orders/ready',async request=>{
    if(!dependencies.floor||!dependencies.ordering) throw new Error('Waiter order service is unavailable.');
    return withStaffContext(request,dependencies,async context=>{
      const layout=await dependencies.floor!.getLayout(context);
      const orders=await dependencies.ordering!.listReadyForService(context,layout.tables.map(table=>table.serviceUnitId));
      return orders.map((order:CustomerOrder)=>({
        orderId:order.orderId,serviceUnitId:order.serviceUnitId,
        lines:order.lines.filter(line=>line.status==='READY').map(line=>({
          lineId:line.lineId,quantity:line.quantity,itemName:line.snapshot.itemName,
          customerInstructions:line.customerInstructions,
          customizations:line.snapshot.customizations.map(group=>({groupName:group.groupName,options:group.optionNames})),
        })),
      }));
    });
  });
  app.get('/api/v1/waiter/tasks',async request=>{
    if(!dependencies.floor||!dependencies.waiterTasks) throw new Error('Waiter tasks are unavailable.');
    return withStaffContext(request,dependencies,async context=>{
      const layout=await dependencies.floor!.getLayout(context);
      const values=await dependencies.waiterTasks!.listOpen(context,layout.tables.map(table=>table.serviceUnitId));
      return values.map(taskResponse);
    });
  });
  for(const action of ['confirm','complete'] as const){
    app.post('/api/v1/waiter/tasks/:taskId/'+action,async(request,reply)=>{
      if(!dependencies.waiterTasks) return reply.code(503).send({code:'UNAVAILABLE',message:'Waiter tasks are unavailable.'});
      if(!validateStaffCsrf(request,environment.staffWebOrigins)) return reply.code(403).send({code:'FORBIDDEN',message:'Request could not be verified.'});
      const params=validateRequest(taskParams,request.params);
      return withStaffContext(request,dependencies,async context=>{
        const result=action==='confirm'
          ? await dependencies.waiterTasks!.confirm(context,params.taskId)
          : await dependencies.waiterTasks!.complete(context,params.taskId);
        return taskResponse(result);
      });
    });
  }

  app.post('/api/v1/waiter/orders/:orderId/lines/:lineId/serve',async(request,reply)=>{
    if(!validateStaffCsrf(request,environment.staffWebOrigins)) return reply.code(403).send({code:'FORBIDDEN',message:'Request could not be verified.'});
    const params=validateRequest(z.object({orderId:z.string().uuid(),lineId:z.string().uuid()}).strict(),request.params);
    const requestId=request.headers['idempotency-key'];
    if(typeof requestId!=='string'||!z.string().uuid().safeParse(requestId).success){
      return reply.code(400).send({code:'VALIDATION_FAILED',message:'A UUID Idempotency-Key header is required.'});
    }
    if(!dependencies.ordering) return reply.code(503).send({code:'UNAVAILABLE',message:'Order serving is unavailable.'});
    return withStaffContext(request,dependencies,async context=>{
      const order=await dependencies.ordering!.serveLine(context,params.orderId,params.lineId,requestId);
      return {orderId:order.orderId,status:order.status,lines:order.lines.map(line=>({lineId:line.lineId,status:line.status}))};
    });
  });
}
