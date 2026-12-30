import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import type { ApiDependencies } from '../composition/dependencies.ts';
import { validateRequest } from '../plugins/validation.ts';
import { resolveGuestContext } from '../plugins/guest-context.ts';
import type { CustomerOrder } from '../../../src/ordering/ordering.ts';

const orderIdParamsSchema = z.object({ orderId: z.string().uuid() }).strict();
const createOrderSchema = z.object({
  customerInstructions: z.string().max(1000).optional(),
}).strict();
const customizationSchema = z.object({
  groupId: z.string().min(1).max(200),
  optionIds: z.array(z.string().min(1).max(200)).max(50),
}).strict();
const addLineSchema = z.object({
  itemId: z.string().uuid(),
  quantity: z.number().int().min(1).max(99),
  customizations: z.array(customizationSchema).max(30),
  customerInstructions: z.string().max(1000).optional(),
}).strict();

function orderResponse(order: CustomerOrder) {
  return {
    orderId: order.orderId,
    serviceUnitId: order.serviceUnitId,
    status: order.status,
    version: order.version,
    subtotalMinorUnits: order.subtotalMinorUnits,
    customerInstructions: order.customerInstructions,
    lines: order.lines.map((line) => ({
      lineId: line.lineId,
      quantity: line.quantity,
      unitPriceMinorUnits: line.unitPriceMinorUnits,
      lineTotalMinorUnits: line.lineTotalMinorUnits,
      customerInstructions: line.customerInstructions,
      status: line.status,
      item: {
        itemId: line.snapshot.itemId,
        name: line.snapshot.itemName,
        description: line.snapshot.itemDescription,
        customizations: line.snapshot.customizations.map((group) => ({
          groupId: group.groupId,
          name: group.groupName,
          options: group.optionNames,
          priceDeltaMinorUnits: group.priceDeltaMinorUnits,
        })),
      },
    })),
    createdAt: order.createdAt.toISOString(),
    updatedAt: order.updatedAt.toISOString(),
    submittedAt: order.submittedAt?.toISOString() ?? null,
  };
}

export async function registerOrderRoutes(
  app: FastifyInstance,
  dependencies: ApiDependencies,
  signingSecret: string,
): Promise<void> {
  app.post('/api/v1/orders', async (request, reply) => {
    const context = await resolveGuestContext(request, dependencies.guestSessions, signingSecret);
    const body = validateRequest(createOrderSchema, request.body ?? {});
    const order = await dependencies.ordering.createDraft(context, body);
    return reply.code(201).send(orderResponse(order));
  });

  app.get('/api/v1/orders/:orderId', async (request) => {
    const context = await resolveGuestContext(request, dependencies.guestSessions, signingSecret);
    const params = validateRequest(orderIdParamsSchema, request.params);
    return orderResponse(await dependencies.ordering.getOwn(context, params.orderId));
  });

  app.post('/api/v1/orders/:orderId/lines', async (request) => {
    const context = await resolveGuestContext(request, dependencies.guestSessions, signingSecret);
    const params = validateRequest(orderIdParamsSchema, request.params);
    const body = validateRequest(addLineSchema, request.body);
    const order = await dependencies.ordering.addLine(context, params.orderId, body);
    return orderResponse(order);
  });

  app.post('/api/v1/orders/:orderId/submit', async (request) => {
    const context = await resolveGuestContext(request, dependencies.guestSessions, signingSecret);
    const params = validateRequest(orderIdParamsSchema, request.params);
    return orderResponse(await dependencies.ordering.submit(context, params.orderId));
  });

  app.post('/api/v1/orders/:orderId/cancel', async (request) => {
    const context = await resolveGuestContext(request, dependencies.guestSessions, signingSecret);
    const params = validateRequest(orderIdParamsSchema, request.params);
    return orderResponse(await dependencies.ordering.cancelDraft(context, params.orderId));
  });
}
