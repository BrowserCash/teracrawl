import Fastify from 'fastify';
import cors from '@fastify/cors';
import { loadEnvNumber, loadEnvString } from './env.js';
import { registerSerpRoutes } from './serp.js';
import { registerCrawlRoutes } from './crawl.js';
import { configurePool, closeAllSessions } from './pool.js';

const DEBUG_LOG = process.env.DEBUG_LOG === '1' || process.env.DEBUG_LOG === 'true';

async function buildServer() {
  const app = Fastify({ logger: true });
  await app.register(cors, { origin: true, credentials: true });

  // Health check endpoint
  app.get('/health', async () => ({ ok: true }));

  // Drain endpoint — closes local pool + all remote Browser.cash sessions
  const drainToken = process.env.DRAIN_TOKEN;
  app.post('/drain', async (req, reply) => {
    if (drainToken) {
      const supplied = req.headers['x-drain-token'] as string | undefined;
      if (!supplied || supplied !== drainToken) {
        return reply.status(403).send({ error: 'forbidden' });
      }
    }
    const result = await closeAllSessions();
    return reply.send({ ok: true, ...result });
  });

  // Register route handlers
  await registerSerpRoutes(app);
  await registerCrawlRoutes(app);

  // 404 handler
  app.setNotFoundHandler((req, reply) => {
    return reply.status(404).send({ error: 'not_found' });
  });

  return app;
}

async function main() {
  const PORT = loadEnvNumber('PORT', 8085);
  const HOST = loadEnvString('HOST', '0.0.0.0');
  const POOL_SIZE = loadEnvNumber('POOL_SIZE', 1);

  // Configure pool size (lazy — no sessions created until first scrape)
  configurePool(POOL_SIZE);

  // Start server
  const app = await buildServer();
  await app.listen({ port: PORT, host: HOST });
  app.log.info(`Server listening on http://${HOST}:${PORT}`);

  // Graceful shutdown — close pool + all remote sessions
  const shutdown = async () => {
    if (DEBUG_LOG) {
      console.log('[crawler] Shutting down...');
    }
    await app.close();
    await closeAllSessions();
    process.exit(0);
  };

  process.on('SIGTERM', shutdown);
  process.on('SIGINT', shutdown);
}

main().catch((err) => {
  console.error('[crawler] Fatal error:', err);
  process.exit(1);
});
