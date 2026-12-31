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
    const transaction=openOAuthTransaction(cookie,state,environment.oauthStateSecret);
    assert.equal(transaction?.linkAccountId,accountId);
    assert.equal(transaction?.provider,'APPLE');
  }finally{await app.close();}
});
