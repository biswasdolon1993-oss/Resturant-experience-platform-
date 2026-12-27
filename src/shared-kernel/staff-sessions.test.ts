import assert from 'node:assert/strict';
import {test} from 'node:test';
import {createStaffSessionService,type ActiveStaffSessionRecord,type NewStaffSessionRecord,type StaffSessionRepository} from './staff-sessions.ts';
const policy={idleTimeoutMs:60_000,absoluteTimeoutMs:3_600_000};
function setup(){let time=1_800_000_000_000;const rows=new Map<string,NewStaffSessionRecord>(),accountVersions=new Map<string,number>();
 const repo:StaffSessionRepository={
  async create(x){rows.set(x.tokenHash,x);if(!accountVersions.has(x.accountId))accountVersions.set(x.accountId,x.credentialVersion);},
  async findActiveByTokenHash(h){const x=rows.get(h);return x?{...x,accountStatus:'ACTIVE',currentCredentialVersion:accountVersions.get(x.accountId)??0} satisfies ActiveStaffSessionRecord:null;},
  async touch(i){const e=[...rows].find(([,x])=>x.sessionId===i.sessionId);if(!e)return false;rows.set(e[0],{...e[1],lastSeenAt:i.at,idleExpiresAt:i.idleExpiresAt});return true;},
  async revokeById(i){const e=[...rows].find(([,x])=>x.sessionId===i.sessionId);if(!e)return false;rows.set(e[0],{...e[1],revokedAt:i.at});return true;},
  async revokeAllByAccount(i){let n=0;for(const [k,x] of rows)if(x.accountId===i.accountId&&x.revokedAt===null){rows.set(k,{...x,revokedAt:i.at});n++;}return n;},
  async rotate(i){const x=rows.get(i.oldTokenHash);if(!x||x.sessionId!==i.oldSessionId||x.revokedAt!==null)return false;rows.set(i.oldTokenHash,{...x,revokedAt:i.at});rows.set(i.replacement.tokenHash,i.replacement);return true;}
 };
 return {rows,accountVersions,service:createStaffSessionService({repository:repo,policy,now:()=>time}),setTime(n:number){time=n;}};
}
test('creates 256-bit opaque token and persists only SHA-256 hash',async()=>{const s=setup(),v=await s.service.create('staff-1',3),x=[...s.rows.values()][0];assert.match(v.token,/^[A-Za-z0-9_-]{43}$/);assert.match(x.tokenHash,/^[a-f0-9]{64}$/);assert.notEqual(x.tokenHash,v.token);assert.equal(x.credentialVersion,3);});
test('resolves session and slides idle expiry without extending absolute expiry',async()=>{const s=setup(),v=await s.service.create('staff-1',1);s.setTime(1_800_000_000_030);const x=await s.service.resolve(v.token);assert.equal(x?.accountId,'staff-1');assert.equal(x?.idleExpiresAt,1_800_000_060_030);assert.equal(x?.absoluteExpiresAt,v.absoluteExpiresAt);});
test('rejects malformed, stale-version, revoked and expired sessions',async()=>{const s=setup();assert.equal(await s.service.resolve('bad'),null);const v=await s.service.create('staff-1',2),x=[...s.rows.values()][0];s.accountVersions.set('staff-1',3);assert.equal(await s.service.resolve(v.token),null);s.accountVersions.set('staff-1',2);s.rows.set(x.tokenHash,{...x,revokedAt:1_800_000_000_001});assert.equal(await s.service.resolve(v.token),null);s.rows.set(x.tokenHash,x);s.setTime(v.idleExpiresAt);assert.equal(await s.service.resolve(v.token),null);});
test('revokes one device session without affecting another',async()=>{const s=setup(),a=await s.service.create('staff-1',1),b=await s.service.create('staff-1',1);assert.equal(await s.service.revoke(a.token),true);assert.equal(await s.service.resolve(a.token),null);assert.equal((await s.service.resolve(b.token))?.accountId,'staff-1');});
test('revokes all account sessions for password-change workflow',async()=>{const s=setup();await s.service.create('staff-1',1);await s.service.create('staff-1',1);await s.service.create('staff-2',1);assert.equal(await s.service.revokeAll('staff-1'),2);assert.equal([...s.rows.values()].filter(x=>x.accountId==='staff-2'&&x.revokedAt===null).length,1);});
test('rotation atomically replaces session and invalidates old token',async()=>{const s=setup(),a=await s.service.create('staff-1',1),b=await s.service.rotate(a.token);assert.ok(b);assert.notEqual(a.token,b.token);assert.equal(await s.service.resolve(a.token),null);assert.equal((await s.service.resolve(b.token))?.accountId,'staff-1');});
test('rotation preserves absolute expiry',async()=>{const s=setup(),a=await s.service.create('staff-1',1);s.setTime(1_800_000_000_030);const b=await s.service.rotate(a.token);assert.equal(b?.absoluteExpiresAt,a.absoluteExpiresAt);});
test('rejects invalid timeout policy',()=>{assert.throws(()=>createStaffSessionService({repository:{} as StaffSessionRepository,policy:{idleTimeoutMs:0,absoluteTimeoutMs:10}}),/expiration policy/);});
test('returned session is frozen and never exposes token hash',async()=>{const s=setup(),v=await s.service.create('staff-1',1);assert.deepEqual(Object.keys(v).sort(),['absoluteExpiresAt','idleExpiresAt','sessionId','token']);assert.equal(Object.isFrozen(v),true);});
