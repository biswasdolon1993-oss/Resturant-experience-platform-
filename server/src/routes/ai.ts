import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import type { FastifyInstance } from 'fastify';
import type { ApiDependencies } from '../composition/dependencies.ts';
import type { ApiEnvironment } from '../config/environment.ts';
import { ApplicationError } from '../../../src/shared-kernel/errors.ts';
import { validateRequest } from '../plugins/validation.ts';
import { resolveGuestContext } from '../plugins/guest-context.ts';
import { validateStaffCsrf, withStaffContext } from '../plugins/staff-context.ts';

const orderSuggestionSchema = z.object({
  itemId: z.string().uuid(),
  customerInstruction: z.string().max(1000),
}).strict();
const assistanceParams = z.object({ requestId: z.string().uuid() }).strict();
const noInput = z.object({}).strict();

export async function registerAiRoutes(
  app: FastifyInstance,
  dependencies: ApiDependencies,
  signingSecret: string,
  environment: Pick<ApiEnvironment, 'staffWebOrigins'>,
): Promise<void> {
  app.post('/api/v1/ai/order/suggest', async (request, reply) => {
    if (!dependencies.centralAiManager) return reply.code(503).send({ code: 'UNAVAILABLE', message: 'AI service is unavailable.' });
    const guest = await resolveGuestContext(request, dependencies.guestSessions, signingSecret);
    const body = validateRequest(orderSuggestionSchema, request.body);
    const menu = await dependencies.catalog.listMenu(guest);
    const item = menu.items.find(candidate => candidate.itemId === body.itemId);
    if (!item) throw new ApplicationError('NOT_FOUND', 'Menu item not found.');
    const result = await dependencies.centralAiManager.coordinate({
      requestId: randomUUID(),
      requestedByActorId: 'guest:' + guest.serviceUnitSessionId,
      context: {
        tenantId: guest.tenantId, outletId: guest.outletId,
        contextVersion: 1, capturedAt: Date.now(),
      },
      routes: [{
        agentId: 'ORDER',
        input: {
          itemId: item.itemId,
          customerInstruction: body.customerInstruction,
          customizationGroups: item.customizationGroups.map(group => ({
            groupId: group.groupId, name: group.name,
            minSelections: group.minSelections, maxSelections: group.maxSelections,
            options: group.options.map(option => ({
              optionId: option.optionId, name: option.name, active: option.active,
            })),
          })),
        },
      }],
    });
    return { results: result };
  });

  app.post('/api/v1/ai/waiter/suggest', async (request, reply) => {
    if (!dependencies.centralAiManager || !dependencies.floor || !dependencies.floorMap || !dependencies.waiterTasks) {
      return reply.code(503).send({ code: 'UNAVAILABLE', message: 'Waiter AI is unavailable.' });
    }
    if (!validateStaffCsrf(request, environment.staffWebOrigins)) {
      return reply.code(403).send({ code: 'FORBIDDEN', message: 'Request could not be verified.' });
    }
    validateRequest(noInput, request.body ?? {});
    return withStaffContext(request, dependencies, async context => {
      const [layout, map] = await Promise.all([
        dependencies.floor!.getLayout(context),
        dependencies.floorMap!.read(context),
      ]);
      const serviceUnitIds = layout.tables.map(table => table.serviceUnitId);
      const tasks = await dependencies.waiterTasks!.listOpen(context, serviceUnitIds);
      const now = Date.now();
      const result = await dependencies.centralAiManager!.coordinate({
        requestId: randomUUID(), requestedByActorId: context.accountId,
        context: {
          tenantId: context.tenantId, outletId: context.outletId,
          contextVersion: context.contextVersion, capturedAt: now,
        },
        routes: [{
          agentId: 'WAITER_ASSISTANT',
          input: {
            assignedServiceUnitIds: serviceUnitIds,
            tasks: tasks.map(task => ({
              taskId: task.taskId, serviceUnitId: task.serviceUnitId,
              taskType: task.taskType, status: task.status === 'OPEN' ? 'OPEN' : 'CONFIRMED',
              ageMinutes: Math.max(0, Math.floor((now - task.createdAt.getTime()) / 60_000)),
            })),
            tableSignals: map.tables.map(table => ({
              serviceUnitId: table.position.serviceUnitId,
              displayName: 'Service unit ' + table.position.serviceUnitId.slice(0, 8),
              openAssistanceCount: table.assistance.length,
              openTaskCount: tasks.filter(task => task.serviceUnitId === table.position.serviceUnitId).length,
              pendingOrderCount: table.lineCounts.SUBMITTED + table.lineCounts.IN_PREPARATION + table.lineCounts.READY,
            })),
          },
        }],
      });
      return { results: result };
    });
  });

  app.post('/api/v1/ai/assistance/:requestId/suggest', async (request, reply) => {
    if (!dependencies.centralAiManager || !dependencies.assistance) {
      return reply.code(503).send({ code: 'UNAVAILABLE', message: 'Table assistance AI is unavailable.' });
    }
    if (!validateStaffCsrf(request, environment.staffWebOrigins)) {
      return reply.code(403).send({ code: 'FORBIDDEN', message: 'Request could not be verified.' });
    }
    const params = validateRequest(assistanceParams, request.params);
    return withStaffContext(request, dependencies, async context => {
      const assistance = await dependencies.assistance!.getForStaff(context, params.requestId);
      const result = await dependencies.centralAiManager!.coordinate({
        requestId: randomUUID(), requestedByActorId: context.accountId,
        context: {
          tenantId: context.tenantId, outletId: context.outletId,
          contextVersion: context.contextVersion, capturedAt: Date.now(),
        },
        routes: [{
          agentId: 'TABLE_ASSISTANCE',
          input: {
            requestId: assistance.requestId,
            requestType: assistance.requestType,
            customerMessage: assistance.customerMessage,
          },
        }],
      });
      return { results: result };
    });
  });
}
