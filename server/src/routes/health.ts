import type { FastifyInstance } from 'fastify';
import type { Database } from '../../../src/infrastructure/postgres/database.ts';

/** Liveness only: this endpoint does not disclose or probe infrastructure state. */
export async function registerHealthRoutes(app: FastifyInstance, database: Database): Promise<void> {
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

  app.get('/health/ready', {
    schema: {
      response: {
        200: {
          type: 'object',
          additionalProperties: false,
          required: ['status'],
          properties: { status: { type: 'string', const: 'ready' } },
        },
        503: {
          type: 'object',
          additionalProperties: false,
          required: ['status'],
          properties: { status: { type: 'string', const: 'not_ready' } },
        },
      },
    },
  }, async (_request, reply) => {
    try {
      await database.query('SELECT 1');
      return { status: 'ready' as const };
    } catch {
      return reply.code(503).send({ status: 'not_ready' as const });
    }
  });
}
