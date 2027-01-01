import assert from 'node:assert/strict';
import test from 'node:test';
import type {
  GuestContext,
  PlatformOperatorContext,
  PolicyVerificationStatus,
  RequestContext,
  ServiceUnitType,
  StaffContext,
  StaffRole,
  SystemContext,
} from './request-context.ts';

const staffContext = {
  actorType: 'STAFF',
  accountId: 'staff-1',
  tenantId: 'tenant-1',
  outletId: 'outlet-1',
  role: 'manager',
  permissions: ['dashboard:read', 'menu:write'],
  sessionId: 'staff-session-1',
  shiftId: 'shift-1',
  verifiedAt: 1_798_000_000_000,
  deviceVerification: 'VERIFIED',
  networkVerification: 'NOT_REQUIRED',
  contextVersion: 1,
} satisfies StaffContext;

const staffContextWithoutShift = {
  ...staffContext,
  shiftId: null,
} satisfies StaffContext;

const guestContext = {
  actorType: 'GUEST',
  tenantId: 'tenant-1',
  outletId: 'outlet-1',
  serviceUnitId: 'table-12',
  serviceUnitType: 'TABLE',
  serviceUnitSessionId: 'table-session-1',
  role: 'guest',
  permissions: ['menu:read', 'order:create'],
} satisfies GuestContext;

const systemContext = {
  actorType: 'SYSTEM',
  tenantId: 'tenant-1',
  outletId: 'outlet-1',
  workflowId: 'kitchen-ticket-consumer',
  correlationId: 'event-1',
  permissions: ['ticket:read:station'],
} satisfies SystemContext;

const platformOperatorContext = {
  actorType: 'PLATFORM_OPERATOR',
  accountId: 'operator-1',
  sessionId: 'operator-session-1',
  role: 'platform_operator',
  permissions: ['tenant:provision'],
} satisfies PlatformOperatorContext;

const contexts: readonly RequestContext[] = [
  staffContext,
  staffContextWithoutShift,
  guestContext,
  systemContext,
  platformOperatorContext,
];

const SERVICE_UNIT_TYPES: readonly ServiceUnitType[] = [
  'TABLE',
  'ROOM',
  'LOUNGE',
];

const POLICY_VERIFICATION_STATUSES: readonly PolicyVerificationStatus[] = [
  'VERIFIED',
  'NOT_REQUIRED',
];

test('request context supports the four non-AI actor categories', () => {
  assert.deepEqual(
    contexts.map((context) => context.actorType),
    ['STAFF', 'STAFF', 'GUEST', 'SYSTEM', 'PLATFORM_OPERATOR'],
  );
});

test('staff and guest contexts require tenant and outlet scope', () => {
  assert.equal(staffContext.tenantId, 'tenant-1');
  assert.equal(staffContext.outletId, 'outlet-1');
  assert.equal(guestContext.tenantId, 'tenant-1');
  assert.equal(guestContext.outletId, 'outlet-1');
});

test('staff context records an optional active shift and resolver verification evidence', () => {
  assert.equal(staffContext.shiftId, 'shift-1');
  assert.equal(staffContextWithoutShift.shiftId, null);
  assert.equal(staffContextWithoutShift.actorType, 'STAFF');
  assert.equal(staffContext.verifiedAt, 1_798_000_000_000);
  assert.equal(staffContext.deviceVerification, 'VERIFIED');
  assert.equal(staffContext.networkVerification, 'NOT_REQUIRED');
  assert.deepEqual(POLICY_VERIFICATION_STATUSES, ['VERIFIED', 'NOT_REQUIRED']);
});

test('guest context is scoped to one service-unit session', () => {
  assert.equal(guestContext.serviceUnitId, 'table-12');
  assert.equal(guestContext.serviceUnitSessionId, 'table-session-1');
  assert.deepEqual(SERVICE_UNIT_TYPES, ['TABLE', 'ROOM', 'LOUNGE']);
});

test('system context carries workflow-specific authority, not a user role', () => {
  assert.equal(systemContext.workflowId, 'kitchen-ticket-consumer');
  assert.deepEqual(systemContext.permissions, ['ticket:read:station']);
  assert.equal('role' in systemContext, false);
  assert.equal('accountId' in systemContext, false);
});

test('platform operator context is not assigned tenant or outlet business scope', () => {
  assert.equal(platformOperatorContext.role, 'platform_operator');
  assert.deepEqual(platformOperatorContext.permissions, ['tenant:provision']);
  assert.equal('tenantId' in platformOperatorContext, false);
  assert.equal('outletId' in platformOperatorContext, false);
});

// Compile-time contract checks. Run tsc over this file for these assertions.
// @ts-expect-error staff context cannot use the guest role
const invalidStaffRole: StaffContext = { ...staffContext, role: 'guest' };
// @ts-expect-error platform operators are not staff roles
const invalidPlatformStaffRole: StaffRole = 'platform_operator';
// @ts-expect-error tenant scope is mandatory for staff requests
const missingStaffTenant: StaffContext = { ...staffContext, tenantId: undefined };
// @ts-expect-error outlet scope is mandatory for guest requests
const missingGuestOutlet: GuestContext = { ...guestContext, outletId: undefined };
// @ts-expect-error shiftId must be explicitly present even when no shift is active
const missingStaffShift: StaffContext = { ...staffContext, shiftId: undefined };
// @ts-expect-error staff verification timestamps must be numeric
const invalidVerifiedAt: StaffContext = { ...staffContext, verifiedAt: 'now' };
// @ts-expect-error unknown verification states are rejected
const invalidDeviceVerification: PolicyVerificationStatus = 'CLIENT_CLAIMED';
// @ts-expect-error staff context must carry device-verification evidence
const missingDeviceVerification: StaffContext = { ...staffContext, deviceVerification: undefined };
// @ts-expect-error staff context must carry network-verification evidence
const missingNetworkVerification: StaffContext = { ...staffContext, networkVerification: undefined };
// @ts-expect-error system actors cannot be represented as AI agents
const aiActor: RequestContext = { actorType: 'AI', tenantId: 't', outletId: 'o' };
// @ts-expect-error unknown service-unit types are rejected
const invalidServiceUnit: ServiceUnitType = 'BEDROOM';
const platformOperatorWithTenant: PlatformOperatorContext = {
  actorType: 'PLATFORM_OPERATOR',
  accountId: 'operator-1',
  sessionId: 'operator-session-1',
  role: 'platform_operator',
  permissions: ['tenant:provision'],
  // @ts-expect-error platform operators must not carry tenant business scope
  tenantId: 'tenant-1',
};
const readonlyContext: StaffContext = staffContext;
if (false) {
  // @ts-expect-error context permissions are immutable
  readonlyContext.permissions.push('menu:write');
}

void invalidStaffRole;
void invalidPlatformStaffRole;
void missingStaffTenant;
void missingGuestOutlet;
void missingStaffShift;
void invalidVerifiedAt;
void invalidDeviceVerification;
void missingDeviceVerification;
void missingNetworkVerification;
void aiActor;
void invalidServiceUnit;
void platformOperatorWithTenant;
void readonlyContext;
