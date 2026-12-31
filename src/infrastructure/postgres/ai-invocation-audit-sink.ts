import type { Database } from './database.ts';
import type { AiInvocationAuditRecord, AiInvocationAuditSink } from '../../ai/central-manager.ts';

/** Persists only bounded audit metadata; prompts and customer messages are never stored. */
export class PostgresAiInvocationAuditSink implements AiInvocationAuditSink {
  private readonly database: Database;
  constructor(database: Database) { this.database = database; }

  async record(entry: AiInvocationAuditRecord): Promise<void> {
    await this.database.query(
      `INSERT INTO ai_invocation_audit
        (tenant_id,outlet_id,invocation_id,requested_by_actor_id,agent_id,
         context_version,outcome,proposal_kind,recorded_at)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)`,
      [
        entry.tenantId, entry.outletId, entry.requestId, entry.requestedByActorId,
        entry.agentId, entry.contextVersion, entry.outcome, entry.proposalKind,
        new Date(entry.recordedAt),
      ],
    );
  }
}
