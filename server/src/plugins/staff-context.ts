import { randomBytes, timingSafeEqual } from 'node:crypto';
import type { FastifyReply, FastifyRequest } from 'fastify';
import { ApplicationError } from '../../../src/shared-kernel/errors.ts';
import type { StaffContext } from '../../../src/shared-kernel/request-context.ts';
import type { ApiDependencies } from '../composition/dependencies.ts';

const SESSION_COOKIE='__Host-staff_session';
const CSRF_COOKIE='__Host-staff_csrf';
const TOKEN=/^[A-Za-z0-9_-]{43}$/;

function cookieValue(request:FastifyRequest,name:string):string|null {
  const raw=request.headers.cookie;
  if(typeof raw!=='string') return null;
  let found:string|null=null;
  for(const part of raw.split(';')){
    const index=part.indexOf('=');
    if(index<0||part.slice(0,index).trim()!==name) continue;
    if(found!==null) return null;
    found=part.slice(index+1).trim();
  }
  return found;
}

export function readStaffSessionToken(request:FastifyRequest):string|null {
  const token=cookieValue(request,SESSION_COOKIE);
  return token!==null&&TOKEN.test(token)?token:null;
}

export function isTrustedStaffOrigin(request:FastifyRequest,allowedOrigins:readonly string[]):boolean {
  const origin=request.headers.origin;
  return typeof origin==='string'&&allowedOrigins.includes(origin);
}

/** Strict double-submit CSRF token plus an exact configured Origin allowlist. */
export function validateStaffCsrf(request:FastifyRequest,allowedOrigins:readonly string[]):boolean {
  if(!isTrustedStaffOrigin(request,allowedOrigins)) return false;
  const cookie=cookieValue(request,CSRF_COOKIE);
  const header=request.headers['x-csrf-token'];
  if(typeof cookie!=='string'||typeof header!=='string'||!TOKEN.test(cookie)||!TOKEN.test(header)) return false;
  const left=Buffer.from(cookie,'utf8'),right=Buffer.from(header,'utf8');
  return left.length===right.length&&timingSafeEqual(left,right);
}

export function issueStaffCsrf(reply:FastifyReply):string {
  const token=randomBytes(32).toString('base64url');
  reply.header('Set-Cookie',`${CSRF_COOKIE}=${token}; Path=/; Secure; SameSite=Strict; Max-Age=900`);
  reply.header('Cache-Control','no-store');
  return token;
}

/** Resolves a fresh server-owned staff context for exactly one request. */
export async function withStaffContext<T>(
  request:FastifyRequest,
  dependencies:ApiDependencies,
  work:(context:StaffContext)=>Promise<T>,
):Promise<T> {
  const resolver=dependencies.staffContextResolver;
  if(!resolver) throw new ApplicationError('INTERNAL','Staff authentication is unavailable.');
  const token=readStaffSessionToken(request);
  const outletSelector=request.headers['x-outlet-id'];
  if(!token||typeof outletSelector!=='string'||outletSelector.trim().length===0){
    throw new ApplicationError('FORBIDDEN','A valid staff session and outlet selection are required.');
  }
  const scope=resolver.beginRequestScope();
  try{
    const context=await resolver.resolve({credential:token,outletSelector},scope);
    return await work(context);
  }finally{
    resolver.closeRequestScope(scope);
  }
}
