import assert from 'node:assert/strict';
import test from 'node:test';
import type { ApiDependencies } from '../composition/dependencies.ts';
import { buildApiApp } from '../app.ts';
import { openOAuthTransaction } from '../auth/oauth-transaction.ts';

function dependencies(overrides:Record<string,unknown>={}):ApiDependencies{
  return {
    database:{async query(){return {rows:[]};}} as unknown as ApiDependencies['database'],
    guestSessions:{} as ApiDependencies['guestSessions'],
    guestSessionInitialization:{} as ApiDependencies['guestSessionInitialization'],
    catalog:{} as ApiDependencies['catalog'],
    ordering:{} as ApiDependencies['ordering'],
    outboxRelay:{} as ApiDependencies['outboxRelay'],
    async close(){},
    ...overrides,
  } as ApiDependencies;
}
const environment={
  nodeEnv:'test' as const,
  logLevel:'silent' as const,
  guestSessionSigningSecret:'test-only-secret-material-at-least-32-bytes',
  staffWebOrigins:['http://localhost:3000'],
  oauthStateSecret:'oauth-state-secret-material-at-least-32-bytes',
  googleOAuth:{
    clientId:'google-client-id',
    clientSecret:'google-client-secret',
    redirectUri:'http://localhost:4000/api/v1/staff/oauth/google/callback',
  },
  appleOAuth:{
    clientId:'apple-services-id',
    teamId:'apple-team',
    keyId:'apple-key',
    privateKey:'test-private-key',
    redirectUri:'https://api.example.test/api/v1/staff/oauth/apple/callback',
  },
};

test('Google OAuth start redirects to Google with PKCE and a short-lived HttpOnly state cookie',async()=>{
  const app=await buildApiApp({environment,dependencies:dependencies()});
  try{
    const response=await app.inject({method:'GET',url:'/api/v1/staff/oauth/google/start'});
    assert.equal(response.statusCode,302);
    const location=new URL(response.headers.location as string);
    assert.equal(location.origin,'https://accounts.google.com');
    assert.equal(location.searchParams.get('response_type'),'code');
    assert.equal(location.searchParams.get('code_challenge_method'),'S256');
    assert.ok(location.searchParams.get('code_challenge'));
    const cookie=String(response.headers['set-cookie']);
    assert.match(cookie,/__Host-vyora_oauth_state=/);
    assert.match(cookie,/HttpOnly/);
    assert.match(cookie,/SameSite=Lax/);
    assert.match(cookie,/Max-Age=600/);
  }finally{await app.close();}
});

test('Apple OAuth start uses form_post and a cross-site secure transaction cookie',async()=>{
  const app=await buildApiApp({environment,dependencies:dependencies()});
  try{
    const response=await app.inject({method:'GET',url:'/api/v1/staff/oauth/apple/start'});
    assert.equal(response.statusCode,302);
    const location=new URL(response.headers.location as string);
    assert.equal(location.origin,'https://appleid.apple.com');
    assert.equal(location.searchParams.get('response_mode'),'form_post');
    assert.equal(location.searchParams.get('scope'),'name email');
    assert.equal(location.searchParams.get('code_challenge'),null);
    const cookie=String(response.headers['set-cookie']);
    assert.match(cookie,/HttpOnly/);
    assert.match(cookie,/SameSite=None/);
    assert.match(cookie,/Secure/);
  }finally{await app.close();}
});

test('OAuth linking start requires an existing authenticated staff session',async()=>{
  const app=await buildApiApp({environment,dependencies:dependencies()});
  try{
    const response=await app.inject({method:'GET',url:'/api/v1/staff/oauth/google/start?intent=link'});
    assert.equal(response.statusCode,401);
  }finally{await app.close();}
});

test('Apple form-post callback parser accepts URL-encoded fields and rejects missing transaction',async()=>{
  const app=await buildApiApp({environment,dependencies:dependencies()});
  try{
    const response=await app.inject({
      method:'POST',
      url:'/api/v1/staff/oauth/apple/callback',
      headers:{'content-type':'application/x-www-form-urlencoded'},
      payload:'state=state-value&code=authorization-code',
    });
    assert.equal(response.statusCode,302);
    assert.match(String(response.headers.location),/oauth=failed/);
    assert.match(String(response.headers['set-cookie']),/Max-Age=0/);
  }finally{await app.close();}
});

test('authenticated account-link start binds the existing account into signed state',async()=>{
  const accountId='550e8400-e29b-41d4-a716-446655440000';
  const deps=dependencies({
    staffAuthentication:{async verify(){return {accountId,sessionId:'session-1'};}},
  });
  const app=await buildApiApp({environment,dependencies:deps});
  try{
    const response=await app.inject({
      method:'GET',url:'/api/v1/staff/oauth/apple/start?intent=link',
      headers:{cookie:'__Host-staff_session='+'A'.repeat(43)},
    });
    assert.equal(response.statusCode,302);
    const location=new URL(response.headers.location as string);
    const state=location.searchParams.get('state');
    const cookie=String(response.headers['set-cookie']).match(/__Host-vyora_oauth_state=([^;]+)/)?.[1];
    assert.ok(state&&cookie);
    const transaction=openOAuthTransaction(cookie,state,environment.oauthStateSecret,Date.now());
    assert.equal(transaction?.linkAccountId,accountId);
    assert.equal(transaction?.provider,'APPLE');
  }finally{await app.close();}
});

test('verified Google callback creates a normal staff session and sets its secure cookie',async()=>{
  let exchangedVerifier:string|undefined;
  let loggedIn:{provider:string;subject:string}|undefined;
  const deps=dependencies({
    oauthCodeExchanger:{async exchange(input:{codeVerifier?:string}){exchangedVerifier=input.codeVerifier;return {idToken:'offline-id-token'};}},
    oauthProviderVerifier:{async verify(input:{provider:'GOOGLE'|'APPLE'}){return {
      provider:input.provider,subject:'google-stable-subject',email:'staff@example.test',emailVerified:true,
    };}},
    staffOAuthAuthentication:{async login(provider:string,subject:string){
      loggedIn={provider,subject};
      return {accountId:'account-1',sessionId:'session-1',token:'S'.repeat(43),idleExpiresAt:1_900_000_100_000,absoluteExpiresAt:1_900_000_200_000};
    }},
  });
  const app=await buildApiApp({environment,dependencies:deps});
  try{
    const start=await app.inject({method:'GET',url:'/api/v1/staff/oauth/google/start'});
    const state=new URL(start.headers.location as string).searchParams.get('state');
    const stateCookie=String(start.headers['set-cookie']).match(/__Host-vyora_oauth_state=([^;]+)/)?.[1];
    if(!state||!stateCookie)throw new Error('OAuth start response omitted state.');
    const callback=await app.inject({
      method:'GET',url:'/api/v1/staff/oauth/google/callback?state='+state+'&code=one-time-code',
      headers:{cookie:'__Host-vyora_oauth_state='+stateCookie},
    });
    assert.equal(callback.statusCode,302);
    assert.match(String(callback.headers.location),/oauth=success/);
    assert.equal(exchangedVerifier?.length,43);
    assert.deepEqual(loggedIn,{provider:'GOOGLE',subject:'google-stable-subject'});
    assert.match(String(callback.headers['set-cookie']),/__Host-staff_session=S{43}/);
    assert.match(String(callback.headers['set-cookie']),/Max-Age=0/);
  }finally{await app.close();}
});

test('verified Apple callback links only the account authenticated at OAuth start',async()=>{
  const accountId='550e8400-e29b-41d4-a716-446655440000';
  let linked:Record<string,unknown>|undefined;
  const deps=dependencies({
    staffAuthentication:{async verify(){return {accountId,sessionId:'session-1'};}},
    oauthCodeExchanger:{async exchange(input:{provider?:string;codeVerifier?:string}) {
      assert.equal(input.codeVerifier,undefined);
      return {idToken:'offline-apple-id-token'};
    }},
    oauthProviderVerifier:{async verify(input:{provider:'GOOGLE'|'APPLE'}){return {
      provider:input.provider,subject:'apple-stable-subject',email:'relay@privaterelay.appleid.com',emailVerified:true,
    };}},
    staffOAuthIdentities:{async linkToAuthenticatedAccount(input:Record<string,unknown>){linked=input;}},
  });
  const app=await buildApiApp({environment,dependencies:deps});
  try{
    const start=await app.inject({
      method:'GET',url:'/api/v1/staff/oauth/apple/start?intent=link',
      headers:{cookie:'__Host-staff_session='+'A'.repeat(43)},
    });
    const state=new URL(start.headers.location as string).searchParams.get('state');
    const stateCookie=String(start.headers['set-cookie']).match(/__Host-vyora_oauth_state=([^;]+)/)?.[1];
    if(!state||!stateCookie)throw new Error('OAuth start response omitted state.');
    const callback=await app.inject({
      method:'POST',url:'/api/v1/staff/oauth/apple/callback',
      headers:{'content-type':'application/x-www-form-urlencoded',cookie:'__Host-vyora_oauth_state='+stateCookie},
      payload:new URLSearchParams({state,code:'apple-one-time-code'}).toString(),
    });
    assert.equal(callback.statusCode,302);
    assert.match(String(callback.headers.location),/oauth=linked/);
    assert.equal(linked?.accountId,accountId);
    assert.equal(linked?.provider,'APPLE');
    assert.equal(linked?.subject,'apple-stable-subject');
    assert.doesNotMatch(String(callback.headers['set-cookie']),/__Host-staff_session=/);
  }finally{await app.close();}
});

test('verified but unlinked provider subject never creates a staff account or session',async()=>{
  let loginCalls=0;
  const deps=dependencies({
    oauthCodeExchanger:{async exchange(){return {idToken:'offline-id-token'};}},
    oauthProviderVerifier:{async verify(input:{provider:'GOOGLE'|'APPLE'}){return {
      provider:input.provider,subject:'not-yet-linked-subject',email:'owner@example.test',emailVerified:true,
    };}},
    staffOAuthAuthentication:{async login(){loginCalls++;return null;}},
  });
  const app=await buildApiApp({environment,dependencies:deps});
  try{
    const start=await app.inject({method:'GET',url:'/api/v1/staff/oauth/google/start'});
    const state=new URL(start.headers.location as string).searchParams.get('state');
    const stateCookie=String(start.headers['set-cookie']).match(/__Host-vyora_oauth_state=([^;]+)/)?.[1];
    if(!state||!stateCookie)throw new Error('OAuth start response omitted state.');
    const callback=await app.inject({
      method:'GET',url:'/api/v1/staff/oauth/google/callback?state='+state+'&code=unlinked-code',
      headers:{cookie:'__Host-vyora_oauth_state='+stateCookie},
    });
    assert.equal(callback.statusCode,302);
    assert.match(String(callback.headers.location),/oauth=not-linked/);
    assert.equal(loginCalls,1);
    assert.doesNotMatch(String(callback.headers['set-cookie']),/__Host-staff_session=/);
  }finally{await app.close();}
});
