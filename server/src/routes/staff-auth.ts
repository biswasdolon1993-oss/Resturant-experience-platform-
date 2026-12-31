import { z } from 'zod';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import type { ApiDependencies } from '../composition/dependencies.ts';
import type { ApiEnvironment } from '../config/environment.ts';
import { validateRequest } from '../plugins/validation.ts';
import {
  isTrustedStaffOrigin, issueStaffCsrf, readStaffSessionToken,
  validateStaffCsrf, withStaffContext,
} from '../plugins/staff-context.ts';

const loginSchema=z.object({
  identifier:z.string().min(1).max(254),
  password:z.string().min(1).max(1024),
}).strict();
const SESSION_COOKIE='__Host-staff_session';
const CSRF_COOKIE='__Host-staff_csrf';
function setCors(request:FastifyRequest,reply:{header(name:string,value:string):unknown},origins:readonly string[]):void {
  const origin=request.headers.origin;
  if(typeof origin==='string'&&origins.includes(origin)){
    reply.header('Access-Control-Allow-Origin',origin);
    reply.header('Access-Control-Allow-Credentials','true');
    reply.header('Vary','Origin');
  }
}
function clearCookie(name:string):string {
  return `${name}=; Path=/; Secure; HttpOnly; SameSite=Lax; Max-Age=0; Expires=Thu, 01 Jan 1970 00:00:00 GMT`;
}

export async function registerStaffAuthenticationRoutes(
  app:FastifyInstance,
  dependencies:ApiDependencies,
  environment:Pick<ApiEnvironment,'staffWebOrigins'>,
):Promise<void>{
  app.get('/api/v1/staff/csrf',async(request,reply)=>{
    setCors(request,reply,environment.staffWebOrigins);
    if(!isTrustedStaffOrigin(request,environment.staffWebOrigins)){
      return reply.code(403).send({code:'FORBIDDEN',message:'Request origin is not allowed.'});
    }
    const token=issueStaffCsrf(reply);
    return {csrfToken:token};
  });

  app.post('/api/v1/staff/login',async(request,reply)=>{
    setCors(request,reply,environment.staffWebOrigins);
    if(!validateStaffCsrf(request,environment.staffWebOrigins)){
      return reply.code(403).send({code:'FORBIDDEN',message:'Request could not be verified.'});
    }
    const body=validateRequest(loginSchema,request.body);
    if(!dependencies.staffAuthentication){
      return reply.code(503).send({code:'UNAVAILABLE',message:'Staff authentication is unavailable.'});
    }
    const result=await dependencies.staffAuthentication.login(body);
    if(!result){
      return reply.code(401).send({code:'UNAUTHENTICATED',message:'Invalid login credentials.'});
    }
    const maxAge=Math.max(0,Math.floor((result.absoluteExpiresAt-Date.now())/1000));
    reply.header('Cache-Control','no-store');
    reply.header('Set-Cookie',`${SESSION_COOKIE}=${result.token}; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=${maxAge}; Expires=${new Date(result.absoluteExpiresAt).toUTCString()}`);
    return {authenticated:true};
  });

  app.get('/api/v1/staff/outlets',async(request,reply)=>{
    setCors(request,reply,environment.staffWebOrigins);
    reply.header('Cache-Control','no-store');
    const token=readStaffSessionToken(request);
    if(!token||!dependencies.staffAuthentication||!dependencies.database){
      return reply.code(401).send({code:'UNAUTHENTICATED',message:'A valid staff session is required.'});
    }
    const principal=await dependencies.staffAuthentication.verify(token);
    if(!principal) return reply.code(401).send({code:'UNAUTHENTICATED',message:'A valid staff session is required.'});
    const result=await dependencies.database.query(
      `SELECT m.tenant_id AS "tenantId",m.outlet_id AS "outletId",
              t.display_name AS "tenantName",o.display_name AS "outletName",m.role
       FROM staff_outlet_memberships m
       INNER JOIN staff_accounts a
         ON a.tenant_id=m.tenant_id AND a.account_id=m.account_id
       INNER JOIN tenants t ON t.tenant_id=m.tenant_id
       INNER JOIN outlets o ON o.tenant_id=m.tenant_id AND o.outlet_id=m.outlet_id
       WHERE m.account_id=$1 AND m.status='ACTIVE' AND a.status='ACTIVE'
         AND t.status='ACTIVE' AND o.status='ACTIVE'
       ORDER BY t.display_name,o.display_name,m.outlet_id`,
      [principal.accountId],
    );
    return {outlets:result.rows};
  });

  app.get('/api/v1/staff/context',async(request,reply)=>{
    setCors(request,reply,environment.staffWebOrigins);
    reply.header('Cache-Control','no-store');
    return withStaffContext(request,dependencies,async context=>({
      authenticated:true,
      accountId:context.accountId,
      tenantId:context.tenantId,
      outletId:context.outletId,
      role:context.role,
      permissions:context.permissions,
      shiftId:context.shiftId,
      contextVersion:context.contextVersion,
    }));
  });

  app.post('/api/v1/staff/logout',async(request,reply)=>{
    setCors(request,reply,environment.staffWebOrigins);
    if(!validateStaffCsrf(request,environment.staffWebOrigins)){
      return reply.code(403).send({code:'FORBIDDEN',message:'Request could not be verified.'});
    }
    const token=readStaffSessionToken(request);
    if(token&&dependencies.staffAuthentication){
      try{await dependencies.staffAuthentication.logout(token);}
      catch{
        reply.header('Set-Cookie',[clearCookie(SESSION_COOKIE),clearCookie(CSRF_COOKIE)]);
        reply.header('Cache-Control','no-store');
        return reply.code(503).send({code:'INTERNAL',message:'The session could not be ended safely.'});
      }
    }
    reply.header('Set-Cookie',[clearCookie(SESSION_COOKIE),clearCookie(CSRF_COOKIE)]);
    reply.header('Cache-Control','no-store');
    return {authenticated:false};
  });
}
