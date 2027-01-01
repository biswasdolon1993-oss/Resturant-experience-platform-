import assert from 'node:assert/strict';
import test from 'node:test';
import type { Database } from './database.ts';
import { PostgresStaffAuthIdentityRepository } from './staff-auth-identity-repository.ts';

test('provider lookup uses stable subject, active identity and active staff account',async()=>{
  let sql='';
  let values:readonly unknown[]=[];
  const database={
    async query(text:string,params:readonly unknown[]=[]){sql=text;values=params;return {rows:[{tenantId:'tenant-1',accountId:'account-1',credentialVersion:'4'}]};},
  } as unknown as Database;
  const repository=new PostgresStaffAuthIdentityRepository(database);
  const identity=await repository.findActiveAccount('GOOGLE','stable-provider-subject');
  assert.deepEqual(identity,{tenantId:'tenant-1',accountId:'account-1',credentialVersion:4});
  assert.match(sql,/provider_subject=\$2/);
  assert.match(sql,/revoked_at IS NULL/);
  assert.match(sql,/a.status='ACTIVE'/);
  assert.deepEqual(values,['GOOGLE','stable-provider-subject']);
  assert.doesNotMatch(sql,/provider_email\s*=/);
});

test('provider linking locks the existing account and inserts identity in one transaction',async()=>{
  const statements:{sql:string;values:readonly unknown[]}[]=[];
  const database={
    async query(){throw new Error('top-level query must not be used');},
    async transaction(work:(tx:{query:(sql:string,values?:readonly unknown[])=>Promise<{rows:unknown[]}>})=>Promise<unknown>){
      return work({async query(sql,values=[]){
        statements.push({sql,values});
        return {rows:sql.includes('SELECT tenant_id')?[{tenantId:'tenant-1'}]:[]};
      }});
    },
  } as unknown as Database;
  const repository=new PostgresStaffAuthIdentityRepository(database);
  await repository.linkToAuthenticatedAccount({
    accountId:'account-1',provider:'APPLE',subject:'apple-subject',
    email:'relay@example.test',emailVerified:true,at:new Date('2026-01-01T00:00:00.000Z'),
  });
  assert.equal(statements.length,2);
  assert.match(statements[0]!.sql,/FOR UPDATE/);
  assert.match(statements[1]!.sql,/INSERT INTO staff_auth_identities/);
  assert.deepEqual(statements[1]!.values,['tenant-1','account-1','APPLE','apple-subject','relay@example.test',true,new Date('2026-01-01T00:00:00.000Z')]);
});

test('provider linking fails closed when the account is missing or inactive',async()=>{
  let insertAttempted=false;
  const database={
    async query(){throw new Error('top-level query must not be used');},
    async transaction(work:(tx:{query:(sql:string,values?:readonly unknown[])=>Promise<{rows:unknown[]}>})=>Promise<unknown>){
      return work({async query(sql){
        if(sql.includes('INSERT INTO'))insertAttempted=true;
        return {rows:[]};
      }});
    },
  } as unknown as Database;
  const repository=new PostgresStaffAuthIdentityRepository(database);
  await assert.rejects(()=>repository.linkToAuthenticatedAccount({
    accountId:'missing-account',provider:'GOOGLE',subject:'subject',
    email:null,emailVerified:false,at:new Date(),
  }),/active authenticated staff account/);
  assert.equal(insertAttempted,false);
});
