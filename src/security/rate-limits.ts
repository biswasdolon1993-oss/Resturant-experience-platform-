import { createHash } from 'node:crypto';

export interface RateLimitPolicy {
  readonly key: string;
  readonly limit: number;
  readonly windowMs: number;
}

export interface RateLimitDecision {
  readonly allowed: boolean;
  readonly retryAfterSeconds: number;
}

export interface RateLimitCounter {
  consume(bucketKey: string, policy: RateLimitPolicy, now?: Date): Promise<RateLimitDecision>;
  prune?(olderThan: Date): Promise<void>;
}

/** Hashes the client identity and route policy before persistence; raw IPs are never stored. */
export class SharedRateLimiter {
  private readonly counter: RateLimitCounter;
  private callsSincePrune = 0;

  constructor(counter: RateLimitCounter) { this.counter = counter; }

  async consume(identity: string, policy: RateLimitPolicy): Promise<RateLimitDecision> {
    if (!identity || !policy.key || !Number.isSafeInteger(policy.limit) || policy.limit < 1 ||
      !Number.isSafeInteger(policy.windowMs) || policy.windowMs < 1) {
      throw new TypeError('A valid identity and rate-limit policy are required.');
    }
    const bucketKey = createHash('sha256').update(policy.key).update('\0').update(identity).digest('hex');
    const decision = await this.counter.consume(bucketKey, policy);
    this.callsSincePrune += 1;
    if (this.callsSincePrune >= 1000 && this.counter.prune) {
      this.callsSincePrune = 0;
      await this.counter.prune(new Date(Date.now() - 24 * 60 * 60 * 1000));
    }
    return decision;
  }
}
