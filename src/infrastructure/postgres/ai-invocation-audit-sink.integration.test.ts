import assert from 'node:assert/strict';
import test from 'node:test';
import { randomUUID } from 'node:crypto';
import { createPostgresDatabase } from './database.ts';
import { PostgresAiInvocationAuditSink } from './ai-invocation-audit-sink.ts';

const connectionString = process.env.TEST_DATABASE_URL;

test('AI invocation audit persists tenant-scoped metadata and rejects mutation', {
  skip: !connectionString ? 'Set TEST_DATABASE_URL to an explicitly designated disposable test database.' : false,
}, async () => {
  const url = new URL(connectionString!);
  const databaseName = url.pathname.replace(/^\/+/, '');
  const host = url.hostname.replace(/^\[|\]$/g, '').toLowerCase();
  if (!(host === 'localhost' || host === '::1' || /^127\./.test(host))) {
    throw new Error('Refusing AI audit integration test against a non-loopback database.');
  }
  if (!/(^|[_-])test($|[_-])/i.test(databaseName)) {
    throw new Error('Refusing AI audit integration test against a database not explicitly named as a test database.');
  }
  const database = createPostgresDatabase({ connectionString, max: 2, application_name: 'vyora-ai-audit-integration-test' });
  const sink = new PostgresAiInvocationAuditSink(database);
  const tenantId = randomUUID();
  const outletId = randomUUID();
  const invocationId = randomUUID() + ':ORDER';
  try {
    await sink.record({
      requestId: invocationId, tenantId, outletId,
      requestedByActorId: 'guest:' + randomUUID(),
      agentId: 'ORDER', contextVersion: 1, outcome: 'SUGGESTED',
      proposalKind: 'ORDER_CUSTOMIZATION', recordedAt: Date.now(),
    });
    const result = await database.query(
      `SELECT tenant_id,outlet_id,invocation_id,agent_id,outcome,proposal_kind
       FROM ai_invocation_audit WHERE tenant_id=$1 AND outlet_id=$2 AND invocation_id=$3`,
      [tenantId, outletId, invocationId],
    );
    assert.equal(result.rowCount, 1);
    assert.equal(result.rows[0].agent_id, 'ORDER');
    assert.equal(result.rows[0].outcome, 'SUGGESTED');
    assert.equal(result.rows[0].proposal_kind, 'ORDER_CUSTOMIZATION');
    await assert.rejects(
      database.query(
        'UPDATE ai_invocation_audit SET outcome=$4 WHERE tenant_id=$1 AND outlet_id=$2 AND invocation_id=$3',
        [tenantId, outletId, invocationId, 'NO_SUGGESTION'],
      ),
      /append-only/i,
    );
  } finally {
    await database.close();
  }
});
