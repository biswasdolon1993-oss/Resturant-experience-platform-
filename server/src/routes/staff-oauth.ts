import type { FastifyInstance, FastifyRequest } from 'fastify';
import type { ApiDependencies } from '../composition/dependencies.ts';
import type { ApiEnvironment } from '../config/environment.ts';
import { createOAuthTransaction, openOAuthTransaction, sealOAuthTransaction } from '../auth/oauth-transaction.ts';
import { buildProviderAuthorizationUrl } from '../auth/provider-authorization-url.ts';
import { NativeOAuthAuthorizationCodeExchanger } from '../auth/oauth-code-exchanger.ts';
import { NativeJwksOAuthProviderVerifier } from '../auth/oauth-provider-verifier.ts';

const STATE_COOKIE='__Host-vyora_oauth_state';
const SESSION_COOKIE='__Host-staff_session';
const TOKEN=/^[A-Za-z0-9_-]{43}$/;
type Provider='google'|'apple';
function provider(value:unknown):Provider|null{return value==='google'||value==='apple'?value:null;}
function cookie(request:FastifyRequest,name:string):string|null{
  const raw=request.headers.cookie;if(typeof raw!=='string')return null;
  let result:string|null=null;
  for(const part of raw.split(';')){const i=part.indexOf('=');if(i>=0&&part.slice(0,i).trim()===name){if(result!==null)return null;result=part.slice(i+1).trim();}}
  return result;
}
function callbackConfig(providerName:Provider,environment:Pick<ApiEnvironment,'staffWebOrigins'|'oauthStateSecret'|'googleOAuth'|'appleOAuth'>){
  if(providerName==='google'&&environment.googleOAuth)return {
    provider:'GOOGLE' as const,clientId:environment.googleOAuth.clientId,redirectUri:environment.googleOAuth.redirectUri,
    exchange:{googleClientId:environment.googleOAuth.clientId,googleClientSecret:environment.googleOAuth.clientSecret},
  };
  if(providerName==='apple'&&environment.appleOAuth)return {
    provider:'APPLE' as const,clientId:environment.appleOAuth.clientId,redirectUri:environment.appleOAuth.redirectUri,
    exchange:{appleClientId:environment.appleOAuth.clientId,appleTeamId:environment.appleOAuth.teamId,
      appleKeyId:environment.appleOAuth.keyId,applePrivateKey:environment.appleOAuth.privateKey},
  };
  return null;
}
function setStateCookie(reply:any,value:string,providerName:Provider):void{
  const sameSite=providerName==='apple'?'None':'Lax';
  reply.header('Set-Cookie',STATE_COOKIE+'='+value+'; Path=/; HttpOnly; Secure; SameSite='+sameSite+'; Max-Age=600');
}
function clearStateCookie(reply:any,providerName:Provider):void{
  const sameSite=providerName==='apple'?'None':'Lax';
  reply.header('Set-Cookie',STATE_COOKIE+'=; Path=/; HttpOnly; Secure; SameSite='+sameSite+'; Max-Age=0; Expires=Thu, 01 Jan 1970 00:00:00 GMT');
}
function frontendRedirect(environment:Pick<ApiEnvironment,'staffWebOrigins'|'oauthStateSecret'|'googleOAuth'|'appleOAuth'>,status:string,providerName:Provider):string{
  const target=new URL('/staff',environment.staffWebOrigins[0]);
  target.searchParams.set('oauth',status);
  target.searchParams.set('provider',providerName);
  return target.toString();
}
function setStaffSession(reply:any,token:string,absoluteExpiresAt:number):void{
  const maxAge=Math.max(0,Math.floor((absoluteExpiresAt-Date.now())/1000));
  const sessionCookie=SESSION_COOKIE+'='+token+'; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age='+maxAge+'; Expires='+new Date(absoluteExpiresAt).toUTCString();
  const current=reply.getHeader('Set-Cookie');
  reply.header('Set-Cookie',[...(Array.isArray(current)?current:typeof current==='string'?[current]:[]),sessionCookie]);
}

export async function registerStaffOAuthRoutes(
  app:FastifyInstance,
  dependencies:ApiDependencies,
  environment:Pick<ApiEnvironment,'staffWebOrigins'|'oauthStateSecret'|'googleOAuth'|'appleOAuth'>,
):Promise<void>{
  const verifier=dependencies.oauthProviderVerifier??new NativeJwksOAuthProviderVerifier();
  const exchanger=dependencies.oauthCodeExchanger??new NativeOAuthAuthorizationCodeExchanger();

  app.get('/api/v1/staff/oauth/:provider/start',async(request,reply)=>{
    reply.header('Cache-Control','no-store');
    const providerName=provider((request.params as {provider?:unknown}).provider);
    if(!providerName)return reply.code(404).send({code:'NOT_FOUND',message:'OAuth provider is not supported.'});
    const config=callbackConfig(providerName,environment);
    if(!config||!environment.oauthStateSecret)return reply.code(503).send({code:'UNAVAILABLE',message:'This sign-in provider is not configured.'});
    const query=request.query as {intent?:unknown};
    let linkAccountId:string|undefined;
    if(query.intent==='link'){
      const token=cookie(request,SESSION_COOKIE);
      if(!token||!TOKEN.test(token)||!dependencies.staffAuthentication)return reply.code(401).send({code:'UNAUTHENTICATED',message:'Sign in with your existing staff account before linking.'});
      const principal=await dependencies.staffAuthentication.verify(token);
      if(!principal)return reply.code(401).send({code:'UNAUTHENTICATED',message:'Sign in with your existing staff account before linking.'});
      linkAccountId=principal.accountId;
    }else if(query.intent!==undefined){
      return reply.code(400).send({code:'INVALID_REQUEST',message:'OAuth intent is invalid.'});
    }
    const transaction=createOAuthTransaction(Date.now(),linkAccountId,config.provider);
    const sealed=sealOAuthTransaction(transaction,environment.oauthStateSecret);
    setStateCookie(reply,sealed,providerName);
    const url=buildProviderAuthorizationUrl({
      provider:config.provider,clientId:config.clientId,redirectUri:config.redirectUri,transaction,
    });
    return reply.code(302).header('Location',url).send();
  });

  const callback=async(request:FastifyRequest,reply:any,providerName:Provider)=>{
    reply.header('Cache-Control','no-store');
    const config=callbackConfig(providerName,environment);
    if(!config||!environment.oauthStateSecret)return reply.code(503).send({code:'UNAVAILABLE',message:'This sign-in provider is not configured.'});
    const body=(request.body&&typeof request.body==='object'?request.body:{}) as Record<string,unknown>;
    const query=(request.query&&typeof request.query==='object'?request.query:{}) as Record<string,unknown>;
    const params=providerName==='apple'?body:query;
    const state=params.state;
    const code=params.code;
    const sealed=cookie(request,STATE_COOKIE);
    const transaction=openOAuthTransaction(sealed,state,environment.oauthStateSecret);
    clearStateCookie(reply,providerName);
    if(typeof params.error==='string'){
      request.log.warn({provider:providerName,stage:'provider_authorization'},'Staff OAuth authorization was not completed');
      return reply.code(302).header('Location',frontendRedirect(environment,'failed',providerName)).send();
    }
    if(!transaction||transaction.provider!==config.provider||typeof code!=='string'||code.length<1||code.length>4096){
      request.log.warn({
        provider:providerName,
        stage:'state_validation',
        statePresent:typeof state==='string'&&state.length>0,
        stateCookiePresent:typeof sealed==='string'&&sealed.length>0,
        codePresent:typeof code==='string'&&code.length>0,
      },'Staff OAuth callback transaction was rejected');
      return reply.code(302).header('Location',frontendRedirect(environment,'failed',providerName)).send();
    }
    let stage='token_exchange';
    try{
      const exchanged=await exchanger.exchange({
        provider:config.provider,code,redirectUri:config.redirectUri,
        ...(config.provider==='GOOGLE'?{codeVerifier:transaction.codeVerifier}:{}),
        config:config.exchange,
      });
      stage='id_token_verification';
      const identity=await verifier.verify({
        provider:config.provider,idToken:exchanged.idToken,clientId:config.clientId,expectedNonce:transaction.nonce,
      });
      stage='identity_validation';
      if(identity.provider!==config.provider||!identity.subject||identity.subject.length>255){
        request.log.warn({provider:providerName,stage},'Staff OAuth provider identity was rejected');
        return reply.code(302).header('Location',frontendRedirect(environment,'failed',providerName)).send();
      }
      if(transaction.linkAccountId){
        stage='account_linking';
        if(!dependencies.staffOAuthIdentities)return reply.code(503).send({code:'UNAVAILABLE',message:'Account linking is unavailable.'});
        await dependencies.staffOAuthIdentities.linkToAuthenticatedAccount({
          accountId:transaction.linkAccountId,provider:config.provider,subject:identity.subject,
          email:identity.email,emailVerified:identity.emailVerified,at:new Date(),
        });
        return reply.code(302).header('Location',frontendRedirect(environment,'linked',providerName)).send();
      }
      stage='staff_account_lookup';
      if(!dependencies.staffOAuthAuthentication)return reply.code(503).send({code:'UNAVAILABLE',message:'Social sign-in is unavailable.'});
      const session=await dependencies.staffOAuthAuthentication.login(config.provider,identity.subject);
      if(!session)return reply.code(302).header('Location',frontendRedirect(environment,'not-linked',providerName)).send();
      stage='staff_session_creation';
      setStaffSession(reply,session.token,session.absoluteExpiresAt);
      return reply.code(302).header('Location',frontendRedirect(environment,'success',providerName)).send();
    }catch(error){
      request.log.warn({
        provider:providerName,
        stage,
        errorType:error instanceof Error?error.name:'UnknownError',
      },'Staff OAuth callback failed');
      return reply.code(302).header('Location',frontendRedirect(environment,'failed',providerName)).send();
    }
  };

  app.get('/api/v1/staff/oauth/google/callback',async(request,reply)=>callback(request,reply,'google'));
  app.post('/api/v1/staff/oauth/apple/callback',async(request,reply)=>callback(request,reply,'apple'));
}
