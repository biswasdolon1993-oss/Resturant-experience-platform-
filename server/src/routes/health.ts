import type { FastifyInstance } from 'fastify';

/** Liveness only: this endpoint does not disclose or probe infrastructure state. */
export async function registerHealthRoutes(app: FastifyInstance): Promise<void> {
  app.get('/health/live', {
    schema: {
      response: {
        200: {
          type: 'object',
          additionalProperties: false,
          required: ['status'],
          properties: { status: { type: 'string', const: 'ok' } },
        },
      },
    },
  }, async () => ({ status: 'ok' as const }));
}
