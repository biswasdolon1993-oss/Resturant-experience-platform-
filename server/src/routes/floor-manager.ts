import { z } from 'zod';
import type { FastifyInstance } from 'fastify';
import type { ApiDependencies } from '../composition/dependencies.ts';
import type { ApiEnvironment } from '../config/environment.ts';
import { ApplicationError } from '../../../src/shared-kernel/errors.ts';
import { validateRequest } from '../plugins/validation.ts';
import { validateStaffCsrf, withStaffContext } from '../plugins/staff-context.ts';

const uuid = z.string().uuid();
const sectionSchema = z.object({
  sectionId: uuid, name: z.string().trim().min(1).max(120),
  sortOrder: z.number().int().min(0).max(1_000_000), active: z.boolean(),
}).strict();
const areaSchema = z.object({
  areaId: uuid, sectionId: uuid, name: z.string().trim().min(1).max(120),
  levelName: z.string().trim().min(1).max(120),
  sortOrder: z.number().int().min(0).max(1_000_000), active: z.boolean(),
}).strict();
const tableSchema = z.object({
  serviceUnitId: uuid, areaId: uuid,
  x: z.number().int().min(0).max(10_000), y: z.number().int().min(0).max(10_000),
  width: z.number().int().min(100).max(10_000), height: z.number().int().min(100).max(10_000),
  rotationDegrees: z.union([z.literal(0), z.literal(90), z.literal(180), z.literal(270)]),
  sortOrder: z.number().int().min(0).max(1_000_000),
}).strict();
const layoutSchema = z.object({
  expectedLayoutVersion: z.number().int().positive().safe(),
  sections: z.array(sectionSchema).max(100),
  areas: z.array(areaSchema).max(300),
  tables: z.array(tableSchema).max(1000),
}).strict();
const assignmentSchema = z.object({
  expectedAssignmentVersion: z.number().int().positive().safe(),
  waiterAccountIds: z.array(uuid).max(100),
}).strict();
const sectionParams = z.object({ sectionId: uuid }).strict();

function layoutResponse(value: {
  layoutVersion: number; assignmentVersion: number; sections: readonly unknown[];
  areas: readonly unknown[]; tables: readonly unknown[]; assignments: readonly unknown[];
}) {
  return {
    layoutVersion: value.layoutVersion, assignmentVersion: value.assignmentVersion,
    sections: value.sections, areas: value.areas, tables: value.tables, assignments: value.assignments,
  };
}

export async function registerFloorManagerRoutes(
  app: FastifyInstance,
  dependencies: ApiDependencies,
  environment: Pick<ApiEnvironment, 'staffWebOrigins'>,
): Promise<void> {
  app.get('/api/v1/floor/layout', async (request, reply) => {
    if (!dependencies.floor) return reply.code(503).send({ code: 'UNAVAILABLE', message: 'Floor service is unavailable.' });
    return withStaffContext(request, dependencies, async context => layoutResponse(await dependencies.floor!.getLayout(context)));
  });

  app.get('/api/v1/floor/map', async (request, reply) => {
    if (!dependencies.floorMap) return reply.code(503).send({ code: 'UNAVAILABLE', message: 'Floor map is unavailable.' });
    return withStaffContext(request, dependencies, async context => {
      const value = await dependencies.floorMap!.read(context);
      return {
        layoutVersion: value.layoutVersion, assignmentVersion: value.assignmentVersion,
        capturedAt: value.capturedAt.toISOString(), sections: value.sections, areas: value.areas,
        assignments: value.assignments,
        tables: value.tables.map(table => ({
          position: table.position, displayStatus: table.displayStatus,
          activeGuestSession: table.activeGuestSession,
          orderLines: table.orderLines, lineCounts: table.lineCounts,
          assistance: table.assistance.map(item => ({
            requestId: item.requestId, requestType: item.requestType,
            status: item.status, createdAt: item.createdAt.toISOString(),
          })),
        })),
      };
    });
  });

  app.put('/api/v1/manager/floor/layout', async (request, reply) => {
    if (!dependencies.floor) return reply.code(503).send({ code: 'UNAVAILABLE', message: 'Floor service is unavailable.' });
    if (!validateStaffCsrf(request, environment.staffWebOrigins)) {
      return reply.code(403).send({ code: 'FORBIDDEN', message: 'Request could not be verified.' });
    }
    const body = validateRequest(layoutSchema, request.body);
    return withStaffContext(request, dependencies, async context =>
      layoutResponse(await dependencies.floor!.saveLayout(context, body)));
  });

  app.put('/api/v1/manager/floor/sections/:sectionId/waiters', async (request, reply) => {
    if (!dependencies.floor) return reply.code(503).send({ code: 'UNAVAILABLE', message: 'Floor service is unavailable.' });
    if (!validateStaffCsrf(request, environment.staffWebOrigins)) {
      return reply.code(403).send({ code: 'FORBIDDEN', message: 'Request could not be verified.' });
    }
    const params = validateRequest(sectionParams, request.params);
    const body = validateRequest(assignmentSchema, request.body);
    return withStaffContext(request, dependencies, async context => ({
      assignmentVersion: await dependencies.floor!.replaceSectionWaiters(context, {
        sectionId: params.sectionId, expectedAssignmentVersion: body.expectedAssignmentVersion,
        waiterAccountIds: body.waiterAccountIds,
      }),
    }));
  });

  app.get('/api/v1/manager/dashboard', async (request, reply) => {
    if (!dependencies.managerDashboard) return reply.code(503).send({ code: 'UNAVAILABLE', message: 'Manager dashboard is unavailable.' });
    return withStaffContext(request, dependencies, async context => {
      if (!['manager', 'owner'].includes(context.role) || !context.permissions.includes('dashboard:read')) {
        throw new ApplicationError('FORBIDDEN', 'Manager dashboard access is required.');
      }
      const value = await dependencies.managerDashboard!.read(context);
      return {
        capturedAt: value.capturedAt.toISOString(), floor: value.floor, orders: value.orders,
        assistance: value.assistance, waiterTasks: value.waiterTasks,
      };
    });
  });
}
