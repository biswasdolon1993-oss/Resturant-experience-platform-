import assert from 'node:assert/strict';
import test from 'node:test';
import { generateKeyPairSync, sign as signBytes } from 'node:crypto';
import { verifyProviderIdToken } from './provider-id-token.ts';

function jwt(privateKey:ReturnType<typeof generateKeyPairSync>['privateKey'],claims:Record<string,unknown>,kid:string):string{
  const header=Buffer.from(JSON.stringify({alg:'RS256',kid,typ:'JWT'})).toString('base64url');
  const payload=Buffer.from(JSON.stringify(claims)).toString('base64url');
  const input=header+'.'+payload;
  const signature=signBytes('RSA-SHA256',Buffer.from(input),privateKey).toString('base64url');
  return input+'.'+signature;
}

test('Google provider ID token verifies offline against supplied JWKS and nonce',async()=>{
  const pair=generateKeyPairSync('rsa',{modulusLength:2048});
  const jwk={...pair.publicKey.export({format:'jwk'}),kid:'offline-google-kid',kty:'RSA',use:'sig',alg:'RS256'};
  const now=1_800_000_000_000;
  const token=jwt(pair.privateKey,{
    iss:'https://accounts.google.com',aud:'google-client',sub:'google-subject-123',
    nonce:'expected-nonce',iat:Math.floor(now/1000),exp:Math.floor(now/1000)+300,
    email:'Staff@Example.test',email_verified:true,
  },'offline-google-kid');
  let requests=0;
  const identity=await verifyProviderIdToken({
    provider:'GOOGLE',idToken:token,clientId:'google-client',expectedNonce:'expected-nonce',now,
    fetcher:async()=>{requests++;return new Response(JSON.stringify({keys:[jwk]}),{status:200});},
  });
  assert.equal(requests,1);
  assert.equal(identity.subject,'google-subject-123');
  assert.equal(identity.email,'staff@example.test');
  assert.equal(identity.emailVerified,true);
});

test('Google provider ID token rejects a multi-audience token without matching azp',async()=>{
  const pair=generateKeyPairSync('rsa',{modulusLength:2048});
  const kid='offline-google-azp-kid';
  const jwk={...pair.publicKey.export({format:'jwk'}),kid,kty:'RSA',use:'sig',alg:'RS256'};
  const now=1_800_000_000_000;
  const token=jwt(pair.privateKey,{
    iss:'https://accounts.google.com',aud:['google-client','another-client'],sub:'subject',
    nonce:'nonce',iat:Math.floor(now/1000),exp:Math.floor(now/1000)+300,
  },kid);
  await assert.rejects(()=>verifyProviderIdToken({
    provider:'GOOGLE',idToken:token,clientId:'google-client',expectedNonce:'nonce',now,
    fetcher:async()=>new Response(JSON.stringify({keys:[jwk]}),{status:200}),
  }),/claims are invalid/);
});
