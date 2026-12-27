/** Unauthenticated liveness probe (Docker HEALTHCHECK etc.): no upstream calls, no token checks. */

import type { FastifyInstance } from 'fastify';

export async function registerHealthRoutes(app: FastifyInstance): Promise<void> {
  app.get('/', async (_request, reply) => {
    reply.redirect('/health');
  });

  app.get('/health', async (_request, reply) => {
    reply.send({ status: 'ok' });
  });
}
