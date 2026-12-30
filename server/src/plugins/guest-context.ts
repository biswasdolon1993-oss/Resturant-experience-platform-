import type { FastifyRequest } from 'fastify';
import { verifyGuestSessionToken } from '../../../src/guest-sessions/guest-session-tokens.ts';
import type { GuestSessionsRepository } from '../../../src/guest-sessions/guest-sessions.ts';
import type { GuestContext } from '../../../src/shared-kernel/request-context.ts';
import { ApplicationError } from '../../../src/shared-kernel/errors.ts';

const GUEST_PERMISSIONS = Object.freeze([
  'menu:read',
  'order:create',
  'order:read:own',
  'order:modify:own',
] as const);

/** Verifies the bearer token and re-reads the referenced OPEN session on every request. */
export async function resolveGuestContext(
  request: FastifyRequest,
  sessions: Pick<GuestSessionsRepository, 'findSession' | 'findServiceUnit'>,
  signingSecret: string,
): Promise<GuestContext> {
  const authorization = request.headers.authorization;
  if (typeof authorization !== 'string' || !authorization.startsWith('Bearer ')) {
    throw new ApplicationError('FORBIDDEN', 'A valid guest session is required.');
  }
  const token = authorization.slice(7);
  const claims = verifyGuestSessionToken(token, signingSecret);
  if (!claims) throw new ApplicationError('FORBIDDEN', 'A valid guest session is required.');

  const [session, unit] = await Promise.all([
    sessions.findSession(claims.tenantId, claims.outletId, claims.serviceUnitSessionId),
    sessions.findServiceUnit(claims.tenantId, claims.outletId, claims.serviceUnitId),
  ]);
  if (
    !session || session.status !== 'OPEN' ||
    session.serviceUnitId !== claims.serviceUnitId ||
    session.tenantId !== claims.tenantId || session.outletId !== claims.outletId ||
    !unit || unit.status !== 'ACTIVE' || unit.unitType !== 'TABLE'
  ) {
    throw new ApplicationError('FORBIDDEN', 'The guest session is no longer active.');
  }

  return Object.freeze({
    actorType: 'GUEST',
    tenantId: claims.tenantId,
    outletId: claims.outletId,
    serviceUnitId: claims.serviceUnitId,
    serviceUnitType: 'TABLE',
    serviceUnitSessionId: claims.serviceUnitSessionId,
    role: 'guest',
    permissions: GUEST_PERMISSIONS,
  });
}
