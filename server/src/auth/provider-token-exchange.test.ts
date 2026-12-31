import assert from 'node:assert/strict';
import test from 'node:test';
import { generateKeyPairSync, createPublicKey, verify as verifySignature } from 'node:crypto';
import { exchangeProviderAuthorizationCode } from './provider-token-exchange.ts';

test('Google code exchange sends the PKCE verifier to the fixed token endpoint',async()=>{
  let seenUrl='';
  let seenBody='';
  const result=await exchangeProviderAuthorizationCode({
    provider:'GOOGLE',code:'single-use-code',redirectUri:'https://api.example.test/callback',
    codeVerifier:'A'.repeat(43),
    config:{
      googleClientId:'google-client',googleClientSecret:'google-secret',
      fetcher:async(input,init)=>{
        seenUrl=String(input);
        seenBody=String(init?.body);
        return new Response(JSON.stringify({id_token:'header.payload.signature'}),{status:200,headers:{'content-type':'application/json'}});
      },
    },
  });
  assert.equal(seenUrl,'https://oauth2.googleapis.com/token');
  assert.equal(new URLSearchParams(seenBody).get('code_verifier'),'A'.repeat(43));
  assert.equal(result.idToken,'header.payload.signature');
});

test('Apple code exchange creates a signed client secret and does not send undocumented PKCE fields',async()=>{
  const pair=generateKeyPairSync('ec',{namedCurve:'prime256v1'});
  let seenBody='';
  await exchangeProviderAuthorizationCode({
    provider:'APPLE',code:'single-use-code',redirectUri:'https://api.example.test/callback',
    config:{
      appleClientId:'apple-services-id',appleTeamId:'team-id',appleKeyId:'key-id',
      applePrivateKey:pair.privateKey.export({type:'pkcs8',format:'pem'}).toString(),
      fetcher:async(_input,init)=>{
        seenBody=String(init?.body);
        return new Response(JSON.stringify({id_token:'header.payload.signature'}),{status:200,headers:{'content-type':'application/json'}});
      },
    },
  });
  const form=new URLSearchParams(seenBody);
  assert.equal(form.get('code_verifier'),null);
  const secret=form.get('client_secret');
  assert.ok(secret);
  const parts=secret!.split('.');
  assert.equal(parts.length,3);
  const header=JSON.parse(Buffer.from(parts[0]!,'base64url').toString('utf8'));
  const claims=JSON.parse(Buffer.from(parts[1]!,'base64url').toString('utf8'));
  assert.equal(header.alg,'ES256');
  assert.equal(header.kid,'key-id');
  assert.equal(claims.iss,'team-id');
  assert.equal(claims.sub,'apple-services-id');
  const valid=verifySignature('sha256',Buffer.from(parts[0]+'.'+parts[1]),createPublicKey(pair.publicKey),Buffer.from(parts[2]!,'base64url'));
  assert.equal(valid,true);
});
