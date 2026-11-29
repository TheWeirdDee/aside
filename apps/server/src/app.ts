/** Assembles the HTTP application: security headers, webhook, health and APIs. */
import { Hono } from 'hono';
import { bodyLimit } from 'hono/body-limit';
import { except } from 'hono/combine';
import { HTTPException } from 'hono/http-exception';
import type { Update } from 'grammy/types';
import { NotFound } from './actions/promise.ts';
import type { AppContext } from './context.ts';
import { constantTimeEqual, randomToken } from './crypto.ts';
import { describeError } from './log.ts';
import { glassRoutes } from './routes/glass.ts';
import { ApiError, errorBody } from './routes/http.ts';
import { setupRoutes } from './routes/setup.ts';
import { processUpdate } from './telegram/updates.ts';

const CSP = [
  "default-src 'self'",
  "img-src 'self' data:",
  "connect-src 'self'",
  "base-uri 'none'",
  "form-action 'self'",
  "frame-ancestors 'none'",
].join('; ');

const JSON_LIMIT = 32 * 1024;

export interface AppOptions {
  /** Extra readiness facts reported by /readyz. */
  readiness?: () => Record<string, boolean | string>;
  /** Mounted in replay mode only. */
  extra?: Hono;
}

export function createApp(app: AppContext, options: AppOptions = {}): Hono {
  const root = new Hono();

  root.use('*', async (c, next) => {
    const requestId = randomToken(9);
    const started = performance.now();
    await next();
    c.res.headers.set('X-Request-Id', requestId);
    c.res.headers.set('X-Content-Type-Options', 'nosniff');
    c.res.headers.set('Referrer-Policy', 'no-referrer');
    if (!c.req.path.startsWith('/v1/')) {
      c.res.headers.set('Content-Security-Policy', CSP);
      c.res.headers.set('X-Frame-Options', 'DENY');
      if (app.config.origin.startsWith('https://')) {
        c.res.headers.set('Strict-Transport-Security', 'max-age=31536000');
      }
    }
    // Paths carry a webhook secret and queries carry setup tokens: log neither.
    const path = c.req.path.startsWith('/tg/webhook/') ? '/tg/webhook' : c.req.path;
    app.log.debug(
      {
        requestId,
        method: c.req.method,
        path,
        status: c.res.status,
        ms: Math.round(performance.now() - started),
      },
      'request',
    );
  });

  const smallBody = bodyLimit({
    maxSize: JSON_LIMIT,
    onError: (c) => c.json(errorBody('invalid_request', 'Body is too large.'), 413),
  });
  root.use('/api/*', smallBody);
  root.use('/v1/*', except('/v1/glass/voice', smallBody));

  root.get('/healthz', (c) => {
    try {
      app.db.prepare('SELECT 1').get();
    } catch (error) {
      app.log.error({ err: describeError(error) }, 'database unavailable');
      return c.json({ ok: false, version: app.config.version, db: 'error' }, 503);
    }
    return c.json({ ok: true, version: app.config.version, db: 'ok' });
  });

  root.get('/readyz', (c) =>
    c.json({
      ok: true,
      replay: app.config.replay,
      calendar: app.oauth !== null || app.config.replay,
      llm: app.llm !== null,
      voice: app.stt !== null,
      ...options.readiness?.(),
    }),
  );

  const webhook = app.config.webhook;
  if (webhook) {
    root.post('/tg/webhook/:secret', bodyLimit({ maxSize: 1024 * 1024 }), async (c) => {
      const pathOk = constantTimeEqual(c.req.param('secret'), webhook.pathSecret);
      const headerOk = constantTimeEqual(
        c.req.header('x-telegram-bot-api-secret-token') ?? '',
        webhook.secret,
      );
      if (!pathOk || !headerOk) {
        return c.json(errorBody('unauthorized', 'Not allowed.'), 401);
      }
      const update = (await c.req.json().catch(() => null)) as Update | null;
      if (!update || !Number.isInteger(update.update_id)) {
        return c.json(errorBody('invalid_request', 'Not an update.'), 400);
      }
      // A failure returns 500 so Telegram delivers the update again.
      await processUpdate(app, update);
      return c.json({ ok: true });
    });
  }

  root.route('/', glassRoutes(app));
  root.route('/', setupRoutes(app));
  if (options.extra) root.route('/', options.extra);

  root.notFound((c) => c.json(errorBody('not_found', 'Not found.'), 404));
  root.onError((error, c) => {
    if (c.req.path.startsWith('/v1/')) c.header('Access-Control-Allow-Origin', '*');
    if (error instanceof ApiError) {
      return c.json(errorBody(error.code, error.message), error.status);
    }
    if (error instanceof NotFound) return c.json(errorBody('not_found', 'Not found.'), 404);
    if (error instanceof HTTPException) {
      return c.json(errorBody('invalid_request', 'Request rejected.'), error.status);
    }
    app.log.error({ err: describeError(error) }, 'request failed');
    return c.json(errorBody('internal', 'Something went wrong.'), 500);
  });

  return root;
}
