import type { Database } from './database.ts';
import type { RateLimitCounter, RateLimitDecision, RateLimitPolicy } from '../../security/rate-limits.ts';

interface CounterRow { request_count: number; window_started_at: Date | string; }

export class PostgresRateLimitCounter implements RateLimitCounter {
  private readonly database: Database;
  constructor(database: Database) { this.database = database; }

  async consume(bucketKey: string, policy: RateLimitPolicy): Promise<RateLimitDecision> {
    const result = await this.database.query<CounterRow>(
      `INSERT INTO api_rate_limit_buckets (bucket_key,policy_key,window_started_at,request_count)
       VALUES ($1,$2,statement_timestamp(),1)
       ON CONFLICT (policy_key,bucket_key) DO UPDATE SET
         window_started_at = CASE
           WHEN api_rate_limit_buckets.window_started_at <= statement_timestamp() - ($3::bigint * interval '1 millisecond')
           THEN statement_timestamp() ELSE api_rate_limit_buckets.window_started_at END,
         request_count = CASE
           WHEN api_rate_limit_buckets.window_started_at <= statement_timestamp() - ($3::bigint * interval '1 millisecond')
           THEN 1 ELSE api_rate_limit_buckets.request_count + 1 END,
         updated_at = statement_timestamp()
       RETURNING request_count, window_started_at`,
      [bucketKey, policy.key, policy.windowMs],
    );
    const row = result.rows[0];
    if (!row) throw new Error('Rate-limit counter did not return a decision.');
    const started = new Date(row.window_started_at).getTime();
    const resetAt = started + policy.windowMs;
    const now = Date.now();
    return { allowed: row.request_count <= policy.limit,
      retryAfterSeconds: Math.max(1, Math.ceil((resetAt - now) / 1000)) };
  }

  async prune(olderThan: Date): Promise<void> {
    await this.database.query(
      'DELETE FROM api_rate_limit_buckets WHERE updated_at < $1',
      [olderThan],
    );
  }
}
