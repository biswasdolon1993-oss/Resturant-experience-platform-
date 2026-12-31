# Tenant-Level Owner Authority

Status: Implemented in migration 0020; application and database integration tests are part of the hardening branch. This describes the intended invariant, not a claim that the migration has been applied to any deployed database.

## Ownership model

- Each restaurant tenant has at most one canonical Owner account, represented by one row in `tenant_owners`.
- The Owner account belongs to that tenant and has an active `owner` membership at every outlet.
- The outlet membership remains the authoritative binding consumed by the existing outlet-scoped request-context resolver. The tenant-level record establishes who is entitled to those Owner memberships.
- Owner activation is a one-time claim. The tenant row is locked during issuance and redemption so concurrent claims and activation issuance serialize against one another.
- A successful claim, creation of all current outlet memberships, registry redemption, and the immutable registry event occur in one PostgreSQL transaction.
- An outlet created after the tenant is claimed automatically receives the canonical Owner membership through a database trigger.
- Database triggers reject a second active Owner identity, demotion/removal of the canonical Owner's membership, and direct mutation/deletion of the canonical tenant Owner row.

## Migration safety

Migration 0020 first checks existing active Owner memberships. If a tenant has multiple active Owner accounts, or its current Owner has a suspended/removed membership in any outlet, migration stops with an explicit error. It does not choose a winner or silently reactivate a removed or suspended membership.

For tenants with one consistent active Owner identity, the migration records that identity and normalizes its membership across all current outlets. Historical inactive Owner memberships belonging to other accounts remain inactive and cannot be reactivated as Owner memberships. The migration rollback removes the tenant-level table and enforcement triggers but deliberately retains existing outlet membership rows; it does not delete staff or access records.

## Ownership transfer

Owner transfer, replacement, and recovery are not implemented by this batch. Direct updates and deletes of `tenant_owners` are blocked until a dedicated, audited transfer workflow is designed. Account suspension remains governed by the existing authoritative `staff_accounts.status` check and does not silently transfer ownership.

## Privacy

The Owner Activation ID remains represented in the registry by a tenant-bound HMAC fingerprint. The activation secret remains stored only as an Argon2id hash. Neither plaintext value is copied into tenant ownership records or audit event details.
