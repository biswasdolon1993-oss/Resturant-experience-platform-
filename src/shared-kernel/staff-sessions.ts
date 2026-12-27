import { createHash, randomBytes, randomUUID } from 'node:crypto';
export interface StaffSessionRecord {readonly sessionId:string;readonly accountId:string;readonly tokenHash:string;readonly credentialVersion:number;readonly createdAt:number;readonly lastSeenAt:number;readonly idleExpiresAt:number;readonly absoluteExpiresAt:number;readonly revokedAt:number|null;}
export interface ActiveStaffSessionRecord extends StaffSessionRecord {readonly accountStatus:'ACTIVE'|'SUSPENDED'|'DISABLED';readonly currentCredentialVersion:number;}
export interface NewStaffSessionRecord extends StaffSessionRecord {}
export interface StaffSessionRepository {
 create(record:NewStaffSessionRecord):Promise<void>;
 findActiveByTokenHash(hash:string):Promise<ActiveStaffSessionRecord|null>;
 /**
  * Must be one atomic conditional database operation. Revalidate the session is
  * unrevoked and unexpired, the joined account is ACTIVE, and both the session
  * and current account credential versions equal credentialVersion. Update
  * last_seen_at/idle_expires_at only if every predicate still holds. A prior
  * findActiveByTokenHash result is not sufficient authorization for this write.
  */
 touch(input:{sessionId:string;credentialVersion:number;absoluteExpiresAt:number;at:number;idleExpiresAt:number}):Promise<boolean>;
 revokeById(input:{sessionId:string;at:number}):Promise<boolean>;
 revokeAllByAccount(input:{accountId:string;at:number}):Promise<number>;
 /**
  * In one transaction, lock/revalidate the old session and current account,
  * require ACTIVE account, matching credential version, unrevoked session,
  * expected idle/absolute expiry values and at before both expiries; then
  * revoke old and insert replacement. Roll back both changes on any failure.
  */
 rotate(input:{oldSessionId:string;oldTokenHash:string;credentialVersion:number;expectedIdleExpiresAt:number;expectedAbsoluteExpiresAt:number;at:number;replacement:NewStaffSessionRecord}):Promise<boolean>;
}
export interface StaffSessionPolicy {readonly idleTimeoutMs:number;readonly absoluteTimeoutMs:number;}
export interface StaffSessionServiceDependencies {readonly repository:StaffSessionRepository;readonly policy:StaffSessionPolicy;readonly now?:()=>number;}
export interface CreatedStaffSession {readonly sessionId:string;readonly token:string;readonly idleExpiresAt:number;readonly absoluteExpiresAt:number;}
export interface ResolvedStaffSession {readonly sessionId:string;readonly accountId:string;readonly credentialVersion:number;readonly idleExpiresAt:number;readonly absoluteExpiresAt:number;}
const HASH=/^[a-f0-9]{64}$/,TOKEN=/^[A-Za-z0-9_-]{43}$/;
const hash=(s:string)=>createHash('sha256').update(s,'utf8').digest('hex');
const ts=(n:number)=>Number.isSafeInteger(n)&&n>=0, dur=(n:number)=>Number.isSafeInteger(n)&&n>0;
function valid(r:ActiveStaffSessionRecord):boolean{return !!r&&typeof r.sessionId==='string'&&!!r.sessionId&&typeof r.accountId==='string'&&!!r.accountId&&HASH.test(r.tokenHash)&&Number.isSafeInteger(r.credentialVersion)&&r.credentialVersion>0&&Number.isSafeInteger(r.currentCredentialVersion)&&r.currentCredentialVersion>0&&ts(r.createdAt)&&ts(r.lastSeenAt)&&ts(r.idleExpiresAt)&&ts(r.absoluteExpiresAt)&&(r.revokedAt===null||ts(r.revokedAt))&&['ACTIVE','SUSPENDED','DISABLED'].includes(r.accountStatus)&&r.idleExpiresAt<=r.absoluteExpiresAt&&r.createdAt<=r.lastSeenAt&&r.lastSeenAt<=r.absoluteExpiresAt;}
export function createStaffSessionService(d:StaffSessionServiceDependencies){
 const {repository:r,policy:p}=d,now=d.now??Date.now;
 if(!dur(p.idleTimeoutMs)||!dur(p.absoluteTimeoutMs)||p.idleTimeoutMs>p.absoluteTimeoutMs)throw new TypeError('Invalid staff session expiration policy.');
 const clock=()=>{const n=now();if(!ts(n))throw new TypeError('Invalid session clock value.');return n;};
 function base(accountId:string,version:number,at:number,absolute=at+p.absoluteTimeoutMs):NewStaffSessionRecord{
  if(typeof accountId!=='string'||!accountId.trim()||!Number.isSafeInteger(version)||version<1)throw new TypeError('Verified account identity and credential version required.');
  const idle=Math.min(at+p.idleTimeoutMs,absolute);if(!ts(absolute)||!ts(idle))throw new TypeError('Session expiry exceeds timestamp range.');
  return Object.freeze({sessionId:randomUUID(),accountId,tokenHash:'',credentialVersion:version,createdAt:at,lastSeenAt:at,idleExpiresAt:idle,absoluteExpiresAt:absolute,revokedAt:null});
 }
 const output=(x:NewStaffSessionRecord,token:string):CreatedStaffSession=>Object.freeze({sessionId:x.sessionId,token,idleExpiresAt:x.idleExpiresAt,absoluteExpiresAt:x.absoluteExpiresAt});
 async function create(accountId:string,credentialVersion:number){const at=clock(),token=randomBytes(32).toString('base64url'),x=Object.freeze({...base(accountId,credentialVersion,at),tokenHash:hash(token)});await r.create(x);return output(x,token);}
 async function resolve(token:unknown):Promise<ResolvedStaffSession|null>{
  if(typeof token!=='string'||!TOKEN.test(token))return null;const at=clock(),x=await r.findActiveByTokenHash(hash(token));
  if(!x||!valid(x)||x.revokedAt!==null||x.accountStatus!=='ACTIVE'||x.credentialVersion!==x.currentCredentialVersion||at>=x.idleExpiresAt||at>=x.absoluteExpiresAt)return null;
  const idle=Math.min(at+p.idleTimeoutMs,x.absoluteExpiresAt);
  if(!ts(idle)||!await r.touch({sessionId:x.sessionId,credentialVersion:x.credentialVersion,absoluteExpiresAt:x.absoluteExpiresAt,at,idleExpiresAt:idle}))return null;
  return Object.freeze({sessionId:x.sessionId,accountId:x.accountId,credentialVersion:x.credentialVersion,idleExpiresAt:idle,absoluteExpiresAt:x.absoluteExpiresAt});
 }
 async function revoke(token:unknown):Promise<boolean>{if(typeof token!=='string'||!TOKEN.test(token))return false;const x=await r.findActiveByTokenHash(hash(token));if(!x||!valid(x)||x.revokedAt!==null)return false;return r.revokeById({sessionId:x.sessionId,at:clock()});}
 async function revokeAll(accountId:string):Promise<number>{if(typeof accountId!=='string'||!accountId.trim())throw new TypeError('Verified account ID required.');return r.revokeAllByAccount({accountId,at:clock()});}
 async function rotate(token:unknown):Promise<CreatedStaffSession|null>{
  if(typeof token!=='string'||!TOKEN.test(token))return null;const at=clock(),old=await r.findActiveByTokenHash(hash(token));
  if(!old||!valid(old)||old.revokedAt!==null||old.accountStatus!=='ACTIVE'||old.credentialVersion!==old.currentCredentialVersion||at>=old.idleExpiresAt||at>=old.absoluteExpiresAt)return null;
  const next=randomBytes(32).toString('base64url'),replacement=Object.freeze({...base(old.accountId,old.credentialVersion,at,old.absoluteExpiresAt),tokenHash:hash(next)});
  if(!await r.rotate({oldSessionId:old.sessionId,oldTokenHash:old.tokenHash,credentialVersion:old.credentialVersion,expectedIdleExpiresAt:old.idleExpiresAt,expectedAbsoluteExpiresAt:old.absoluteExpiresAt,at,replacement}))return null;
  return output(replacement,next);
 }
 return Object.freeze({create,resolve,revoke,revokeAll,rotate});
}
