import { z } from 'zod';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import type { ApiDependencies } from '../composition/dependencies.ts';
import type { ApiEnvironment } from '../config/environment.ts';
import { validateRequest } from '../plugins/validation.ts';
import { isTrustedStaffOrigin, validateStaffCsrf, withStaffContext } from '../plugins/staff-context.ts';

const tokenSchema = z.string().regex(/^[A-Za-z0-9_-]{32}$/);
const bootstrapQuerySchema = z.object({ invitation: tokenSchema }).strict();
const issueInvitationSchema = z.object({ authorizedEmail: z.string().email().max(254) }).strict();
const sendOtpSchema = z.object({ invitationToken: tokenSchema, fullName: z.string().min(2).max(120) }).strict();
const verifyOtpSchema = z.object({ invitationToken: tokenSchema, otp: z.string().regex(/^\d{6}$/) }).strict();
const webauthnOptionsSchema = z.object({ invitationToken: tokenSchema }).strict();
const webauthnVerifySchema = z.object({
  invitationToken: tokenSchema,
  registrationSessionId: z.string().regex(/^[A-Za-z0-9_-]{32,128}$/),
  credential: z.record(z.string(), z.unknown()),
}).strict();
const completeSchema = z.object({ invitationToken: tokenSchema, pin: z.string().regex(/^\d{4,6}$/) }).strict();

function setCors(request: FastifyRequest, reply: { header(name: string, value: string): unknown }, origins: readonly string[]): void {
  const origin = request.headers.origin;
  if (typeof origin === 'string' && origins.includes(origin)) {
    reply.header('Access-Control-Allow-Origin', origin);
    reply.header('Access-Control-Allow-Credentials', 'true');
    reply.header('Vary', 'Origin');
  }
}

function requireTrustedOrigin(request: FastifyRequest, origins: readonly string[]): boolean {
  return isTrustedStaffOrigin(request, origins);
}

function allowReadOriginWhenPresent(request: FastifyRequest, origins: readonly string[]): boolean {
  const origin = request.headers.origin;
  return origin === undefined || (typeof origin === 'string' && origins.includes(origin));
}

export async function registerManagerRegistrationRoutes(
  app: FastifyInstance,
  dependencies: ApiDependencies,
  environment: Pick<ApiEnvironment, 'staffWebOrigins'>,
): Promise<void> {
  const service = dependencies.managerRegistration;

  app.post('/api/v1/manager-registration/invitations', async (request, reply) => {
    setCors(request, reply, environment.staffWebOrigins);
    if (!validateStaffCsrf(request, environment.staffWebOrigins)) {
      return reply.code(403).send({ code: 'FORBIDDEN', message: 'Request could not be verified.' });
    }
    if (!service) return reply.code(503).send({ code: 'UNAVAILABLE', message: 'Manager registration is unavailable.' });
    const body = validateRequest(issueInvitationSchema, request.body);
    return withStaffContext(request, dependencies, async (context) => {
      const invitation = await service.issueInvitation({
        owner: {
          accountId: context.accountId,
          tenantId: context.tenantId,
          outletId: context.outletId,
          role: context.role,
        },
        authorizedEmail: body.authorizedEmail,
      });
      reply.header('Cache-Control', 'no-store');
      return { managerId: invitation.managerId, invitationToken: invitation.invitationToken, expiresAt: invitation.expiresAt };
    });
  });

  app.get('/api/v1/manager-registration/bootstrap', async (request, reply) => {
    setCors(request, reply, environment.staffWebOrigins);
    if (!allowReadOriginWhenPresent(request, environment.staffWebOrigins)) {
      return reply.code(403).send({ code: 'FORBIDDEN', message: 'Request origin is not allowed.' });
    }
    if (!service) return reply.code(503).send({ code: 'UNAVAILABLE', message: 'Manager registration is unavailable.' });
    const query = validateRequest(bootstrapQuerySchema, request.query);
    reply.header('Cache-Control', 'no-store');
    return service.bootstrap(query.invitation);
  });

  app.post('/api/v1/manager-registration/otp/send', async (request, reply) => {
    setCors(request, reply, environment.staffWebOrigins);
    if (!requireTrustedOrigin(request, environment.staffWebOrigins)) {
      return reply.code(403).send({ code: 'FORBIDDEN', message: 'Request origin is not allowed.' });
    }
    if (!service) return reply.code(503).send({ code: 'UNAVAILABLE', message: 'Manager registration is unavailable.' });
    const body = validateRequest(sendOtpSchema, request.body);
    await service.sendOtp(body);
    reply.header('Cache-Control', 'no-store');
    return { sent: true };
  });

  app.post('/api/v1/manager-registration/otp/verify', async (request, reply) => {
    setCors(request, reply, environment.staffWebOrigins);
    if (!requireTrustedOrigin(request, environment.staffWebOrigins)) {
      return reply.code(403).send({ code: 'FORBIDDEN', message: 'Request origin is not allowed.' });
    }
    if (!service) return reply.code(503).send({ code: 'UNAVAILABLE', message: 'Manager registration is unavailable.' });
    const body = validateRequest(verifyOtpSchema, request.body);
    await service.verifyOtp(body);
    reply.header('Cache-Control', 'no-store');
    return { verified: true };
  });

  app.post('/api/v1/manager-registration/webauthn/options', async (request, reply) => {
    setCors(request, reply, environment.staffWebOrigins);
    if (!requireTrustedOrigin(request, environment.staffWebOrigins)) {
      return reply.code(403).send({ code: 'FORBIDDEN', message: 'Request origin is not allowed.' });
    }
    if (!service) return reply.code(503).send({ code: 'UNAVAILABLE', message: 'Manager registration is unavailable.' });
    const body = validateRequest(webauthnOptionsSchema, request.body);
    const options = await service.webauthnOptions(body);
    reply.header('Cache-Control', 'no-store');
    return options;
  });

  app.post('/api/v1/manager-registration/webauthn/verify', async (request, reply) => {
    setCors(request, reply, environment.staffWebOrigins);
    if (!requireTrustedOrigin(request, environment.staffWebOrigins)) {
      return reply.code(403).send({ code: 'FORBIDDEN', message: 'Request origin is not allowed.' });
    }
    if (!service) return reply.code(503).send({ code: 'UNAVAILABLE', message: 'Manager registration is unavailable.' });
    const body = validateRequest(webauthnVerifySchema, request.body);
    await service.verifyWebAuthn(body);
    reply.header('Cache-Control', 'no-store');
    return { verified: true };
  });

  app.post('/api/v1/manager-registration/complete', async (request, reply) => {
    setCors(request, reply, environment.staffWebOrigins);
    if (!requireTrustedOrigin(request, environment.staffWebOrigins)) {
      return reply.code(403).send({ code: 'FORBIDDEN', message: 'Request origin is not allowed.' });
    }
    if (!service) return reply.code(503).send({ code: 'UNAVAILABLE', message: 'Manager registration is unavailable.' });
    const body = validateRequest(completeSchema, request.body);
    const result = await service.complete(body);
    reply.header('Cache-Control', 'no-store');
    return result;
  });
}
