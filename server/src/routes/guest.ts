import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import type { ApiDependencies } from '../composition/dependencies.ts';
import { validateRequest } from '../plugins/validation.ts';
import { resolveGuestContext } from '../plugins/guest-context.ts';

const initializeSchema = z.object({ qrSecret: z.string().min(1).max(128) }).strict();

export async function registerGuestRoutes(
  app: FastifyInstance,
  dependencies: ApiDependencies,
  signingSecret: string,
): Promise<void> {
  app.post('/api/v1/guest/sessions/initialize', async (request, reply) => {
    const body = validateRequest(initializeSchema, request.body);
    const result = await dependencies.guestSessionInitialization.initialize(body.qrSecret);
    return reply.code(201).send({
      token: result.token,
      expiresAt: result.expiresAt.toISOString(),
      serviceUnitId: result.serviceUnitId,
      serviceUnitSessionId: result.serviceUnitSessionId,
    });
  });

  app.get('/api/v1/guest/menu', async (request) => {
    const context = await resolveGuestContext(request, dependencies.guestSessions, signingSecret);
    const menu = await dependencies.catalog.listMenu(context);
    return {
      categories: menu.categories.map((category) => ({
        categoryId: category.categoryId,
        name: category.name,
        sortOrder: category.sortOrder,
      })),
      items: menu.items.map((item) => ({
        itemId: item.itemId,
        categoryId: item.categoryId,
        name: item.name,
        description: item.description,
        basePriceMinorUnits: item.basePriceMinorUnits,
        customizationGroups: item.customizationGroups.map((group) => ({
          groupId: group.groupId,
          name: group.name,
          required: group.required,
          minSelections: group.minSelections,
          maxSelections: group.maxSelections,
          options: group.options.filter((option) => option.active).map((option) => ({
            optionId: option.optionId,
            name: option.name,
            priceDeltaMinorUnits: option.priceDeltaMinorUnits,
          })),
        })),
      })),
    };
  });
}
