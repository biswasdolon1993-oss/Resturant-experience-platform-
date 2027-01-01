import { createHmac } from 'node:crypto';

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

/** Uses a keyed HMAC for client identity and route policy; raw IPs are never stored and bucket digests cannot be precomputed without the server secret. */
export class SharedRateLimiter {
  private readonly counter: RateLimitCounter;
  private readonly identityHashSecret: string;
  private callsSincePrune = 0;

  constructor(counter: RateLimitCounter, identityHashSecret: string) {
    if (Buffer.byteLength(identityHashSecret, 'utf8') < 32) throw new TypeError('Rate-limit identity secret must contain at least 32 bytes.');
    this.counter = counter;
    this.identityHashSecret = identityHashSecret;
  }

  async consume(identity: string, policy: RateLimitPolicy): Promise<RateLimitDecision> {
    if (!identity || !policy.key || !Number.isSafeInteger(policy.limit) || policy.limit < 1 ||
      !Number.isSafeInteger(policy.windowMs) || policy.windowMs < 1) {
      throw new TypeError('A valid identity and rate-limit policy are required.');
    }
    const bucketKey = createHmac('sha256', this.identityHashSecret).update(policy.key).update('\0').update(identity).digest('hex');
    const decision = await this.counter.consume(bucketKey, policy);
    this.callsSincePrune += 1;
    if (this.callsSincePrune >= 1000 && this.counter.prune) {
      this.callsSincePrune = 0;
      await this.counter.prune(new Date(Date.now() - 24 * 60 * 60 * 1000));
    }
    return decision;
  }
}
