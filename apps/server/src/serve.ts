/** Listening and shutting down cleanly. */
import { serve } from '@hono/node-server';
import type { Hono } from 'hono';
import type { AppContext } from './context.ts';

const SHUTDOWN_LIMIT = 10_000;

export function listen(
  app: AppContext,
  server: Hono,
  address: { port: number; hostname?: string },
  cleanup: () => Promise<void>,
): void {
  const http = serve({ fetch: server.fetch, ...address }, (info) => {
    app.log.info({ port: info.port, origin: app.config.origin }, 'aside listening');
  });
  let closing = false;
  const shutdown = (signal: string): void => {
    if (closing) return;
    closing = true;
    app.log.info({ signal }, 'shutting down');
    const force = setTimeout(() => process.exit(1), SHUTDOWN_LIMIT);
    force.unref();
    void (async () => {
      app.bus.close();
      await cleanup();
      http.close();
      // Let in-flight sends finish before the database closes.
      await app.tasks.idle();
      app.db.close();
      process.exit(0);
    })();
  };
  process.on('SIGINT', () => shutdown('SIGINT'));
  process.on('SIGTERM', () => shutdown('SIGTERM'));
}
