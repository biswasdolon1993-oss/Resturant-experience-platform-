-- Migration: 0017_shared_rate_limits
-- Atomic, cross-instance fixed-window rate-limit buckets. Keys are SHA-256 digests; raw client IPs are never stored.
BEGIN;
CREATE TABLE api_rate_limit_buckets (
  bucket_key CHAR(64) NOT NULL,
  policy_key TEXT NOT NULL,
  window_started_at TIMESTAMPTZ NOT NULL,
  request_count INTEGER NOT NULL,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),
  CONSTRAINT api_rate_limit_buckets_pkey PRIMARY KEY (policy_key, bucket_key),
  CONSTRAINT api_rate_limit_buckets_policy_check CHECK (length(policy_key) BETWEEN 1 AND 64),
  CONSTRAINT api_rate_limit_buckets_key_check CHECK (bucket_key ~ '^[0-9a-f]{64}$'),
  CONSTRAINT api_rate_limit_buckets_count_check CHECK (request_count > 0)
);
CREATE INDEX api_rate_limit_buckets_updated_idx ON api_rate_limit_buckets (updated_at);
COMMENT ON TABLE api_rate_limit_buckets IS 'Shared API abuse-control counters; bucket keys are SHA-256 digests and expire through periodic pruning.';
COMMIT;
