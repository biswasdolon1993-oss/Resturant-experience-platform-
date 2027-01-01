import { z } from 'zod';
import type { FastifyInstance } from 'fastify';
import type { ApiDependencies } from '../composition/dependencies.ts';
import type { ApiEnvironment } from '../config/environment.ts';
import { ApplicationError } from '../../../src/shared-kernel/errors.ts';
import { validateRequest } from '../plugins/validation.ts';
import { resolveGuestContext } from '../plugins/guest-context.ts';
import { validateStaffCsrf, withStaffContext } from '../plugins/staff-context.ts';

const createSchema=z.object({
  requestType:z.enum(['WAITER','WATER','BILL','GENERAL']),
  customerMessage:z.string().max(1000).optional(),
}).strict();
const idSchema=z.object({requestId:z.string().uuid()}).strict();

function response(value:{requestId:string;serviceUnitId:string;requestType:string;customerMessage:string;status:string;createdAt:Date;acknowledgedAt:Date|null;resolvedAt:Date|null}){
  return {requestId:value.requestId,serviceUnitId:value.serviceUnitId,requestType:value.requestType,
    customerMessage:value.customerMessage,status:value.status,createdAt:value.createdAt.toISOString(),
    acknowledgedAt:value.acknowledgedAt?.toISOString()??null,resolvedAt:value.resolvedAt?.toISOString()??null};
}

export async function registerAssistanceRoutes(app:FastifyInstance,dependencies:ApiDependencies,
  signingSecret:string,environment:Pick<ApiEnvironment,'staffWebOrigins'>):Promise<void>{
  app.post('/api/v1/guest/assistance',async(request,reply)=>{
    if(!dependencies.assistance) return reply.code(503).send({code:'UNAVAILABLE',message:'Assistance is unavailable.'});
    const context=await resolveGuestContext(request,dependencies.guestSessions,signingSecret);
    const body=validateRequest(createSchema,request.body);
    const result=await dependencies.assistance.create(context,body);
    return reply.code(201).send(response(result));
  });
  app.get('/api/v1/guest/assistance/:requestId',async request=>{
    if(!dependencies.assistance) throw new ApplicationError('INTERNAL','Assistance is unavailable.');
    const context=await resolveGuestContext(request,dependencies.guestSessions,signingSecret);
    const params=validateRequest(idSchema,request.params);
    return response(await dependencies.assistance.getOwn(context,params.requestId));
  });
  app.get('/api/v1/assistance/queue',async request=>{
    if(!dependencies.assistance||!dependencies.floor) throw new Error('Assistance is unavailable.');
    return withStaffContext(request,dependencies,async context=>{
      const layout=await dependencies.floor!.getLayout(context);
      const ids=layout.tables.map(table=>table.serviceUnitId);
      const values=await dependencies.assistance!.listOpen(context,ids);
      return values.map(response);
    });
  });
  app.get('/api/v1/assistance/:requestId',async request=>{
    if(!dependencies.assistance) throw new Error('Assistance is unavailable.');
    const params=validateRequest(idSchema,request.params);
    return withStaffContext(request,dependencies,async context=>response(await dependencies.assistance!.getForStaff(context,params.requestId)));
  });
  for(const action of ['acknowledge','resolve'] as const){
    app.post('/api/v1/assistance/:requestId/'+action,async(request,reply)=>{
      if(!dependencies.assistance) return reply.code(503).send({code:'UNAVAILABLE',message:'Assistance is unavailable.'});
      if(!validateStaffCsrf(request,environment.staffWebOrigins)) return reply.code(403).send({code:'FORBIDDEN',message:'Request could not be verified.'});
      const params=validateRequest(idSchema,request.params);
      return withStaffContext(request,dependencies,async context=>{
        const result=action==='acknowledge'
          ? await dependencies.assistance!.acknowledge(context,params.requestId)
          : await dependencies.assistance!.resolve(context,params.requestId);
        return response(result);
      });
    });
  }
}
