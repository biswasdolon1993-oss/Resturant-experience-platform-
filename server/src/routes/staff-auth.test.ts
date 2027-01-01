import assert from 'node:assert/strict';
import test from 'node:test';
import type { ApiDependencies } from '../composition/dependencies.ts';
import { buildApiApp } from '../app.ts';

const origin='http://localhost:3000';
const token='S'.repeat(43);
const environment={nodeEnv:'test' as const,logLevel:'silent' as const,
  guestSessionSigningSecret:'staff-auth-test-secret-material-at-least-32-bytes',
  staffWebOrigins:[origin]};
function dependencies(overrides:{login?:()=>Promise<unknown>;logout?:()=>Promise<boolean>;outlets?:readonly unknown[]}={}):ApiDependencies{
  let closed=false;
  return {
    database:{
      async query(){
        return {rows:[...(overrides.outlets??[])]};
      },
    } as unknown as ApiDependencies['database'],
    guestSessions:{} as ApiDependencies['guestSessions'],
    guestSessionInitialization:{} as ApiDependencies['guestSessionInitialization'],
    catalog:{} as ApiDependencies['catalog'],
    ordering:{} as ApiDependencies['ordering'],
    outboxRelay:{start(){},async stop(){}} as unknown as ApiDependencies['outboxRelay'],
    staffAuthentication:{
      async login(){return overrides.login?overrides.login():{
        sessionId:'session-1',token,idleExpiresAt:Date.now()+600_000,absoluteExpiresAt:Date.now()+3_600_000,
      };},
      async verify(){return {accountId:'staff-1',sessionId:'session-1'};},
      async logout(){return overrides.logout?overrides.logout():true;},
    } as unknown as ApiDependencies['staffAuthentication'],
    async close(){closed=true;},
  };
}
async function csrf(app:Awaited<ReturnType<typeof buildApiApp>>){
  const response=await app.inject({method:'GET',url:'/api/v1/staff/csrf',headers:{origin}});
  const setCookie=response.headers['set-cookie'];
  const cookie=Array.isArray(setCookie)?setCookie[0]:setCookie;
  assert.equal(response.statusCode,200);
  const value=String(cookie).match(/__Host-staff_csrf=([A-Za-z0-9_-]{43})/)?.[1];
  assert.ok(value);
  return {value,cookie:String(cookie).split(';')[0]};
}

test('staff CSRF bootstrap only accepts an explicitly trusted origin',async()=>{
  const app=await buildApiApp({environment,dependencies:dependencies()});
  try{
    const denied=await app.inject({method:'GET',url:'/api/v1/staff/csrf',headers:{origin:'https://attacker.example'}});
    assert.equal(denied.statusCode,403);
    const allowed=await csrf(app);
    assert.equal(allowed.value.length,43);
  }finally{await app.close();}
});

test('staff login requires matching CSRF cookie and header before authentication',async()=>{
  let called=false;
  const deps=dependencies({login:async()=>{called=true;return null;}});
  const app=await buildApiApp({environment,dependencies:deps});
  try{
    const denied=await app.inject({method:'POST',url:'/api/v1/staff/login',headers:{origin},payload:{identifier:'staff@example.com',password:'secret'}});
    assert.equal(denied.statusCode,403);
    assert.equal(called,false);
    const challenge=await csrf(app);
    const accepted=await app.inject({method:'POST',url:'/api/v1/staff/login',
      headers:{origin,cookie:challenge.cookie,'x-csrf-token':challenge.value},
      payload:{identifier:'staff@example.com',password:'secret'}});
    assert.equal(accepted.statusCode,401);
    assert.equal(called,true);
  }finally{await app.close();}
});

test('successful staff login sets only a Secure HttpOnly session cookie',async()=>{
  const app=await buildApiApp({environment,dependencies:dependencies()});
  try{
    const challenge=await csrf(app);
    const response=await app.inject({method:'POST',url:'/api/v1/staff/login',
      headers:{origin,cookie:challenge.cookie,'x-csrf-token':challenge.value},
      payload:{identifier:'staff@example.com',password:'secret'}});
    assert.equal(response.statusCode,200);
    assert.deepEqual(response.json(),{authenticated:true});
    const setCookie=response.headers['set-cookie'];
    const cookie=Array.isArray(setCookie)?setCookie.join(';'):String(setCookie);
    assert.match(cookie,/__Host-staff_session=/);
    assert.match(cookie,/HttpOnly/);
    assert.match(cookie,/Secure/);
    assert.match(cookie,/SameSite=Lax/);
    assert.equal(response.body.includes(token),false);
  }finally{await app.close();}
});

test('staff logout validates CSRF and clears both browser cookies',async()=>{
  const app=await buildApiApp({environment,dependencies:dependencies()});
  try{
    const challenge=await csrf(app);
    const response=await app.inject({method:'POST',url:'/api/v1/staff/logout',
      headers:{origin,cookie:challenge.cookie+'; __Host-staff_session='+token,'x-csrf-token':challenge.value}});
    assert.equal(response.statusCode,200);
    assert.deepEqual(response.json(),{authenticated:false});
    const setCookie=response.headers['set-cookie'];
    const values=Array.isArray(setCookie)?setCookie:[String(setCookie)];
    assert.equal(values.some(value=>value.includes('__Host-staff_session=')&&value.includes('Max-Age=0')),true);
    assert.equal(values.some(value=>value.includes('__Host-staff_csrf=')&&value.includes('Max-Age=0')),true);
  }finally{await app.close();}
});

test('staff outlet choices require a valid session and return active membership records',async()=>{
  const outlet={tenantId:'tenant-1',outletId:'outlet-1',tenantName:'Tenant',outletName:'Main outlet',role:'manager'};
  const app=await buildApiApp({environment,dependencies:dependencies({outlets:[outlet]})});
  try{
    const denied=await app.inject({method:'GET',url:'/api/v1/staff/outlets'});
    assert.equal(denied.statusCode,401);
    const accepted=await app.inject({method:'GET',url:'/api/v1/staff/outlets',
      headers:{origin,cookie:'__Host-staff_session='+token}});
    assert.equal(accepted.statusCode,200);
    assert.deepEqual(accepted.json(),{outlets:[outlet]});
  }finally{await app.close();}
});
