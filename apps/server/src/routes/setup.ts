/** The phone-browser setup page and its API (PRD 12.3, FR-SETUP-01..05). */
import { readFileSync } from 'node:fs';
import { Hono } from 'hono';
import { deleteCookie, getCookie, setCookie } from 'hono/cookie';
import { createMiddleware } from 'hono/factory';
import { z } from 'zod';
import { deleteAccount, disconnectGoogle, REMOVE_BOT_HINT } from '../actions/account.ts';
import { republishQueue } from '../actions/chat.ts';
import type { AppContext } from '../context.ts';
import { constantTimeEqual, normalizePairingCode, pkceChallenge, randomToken } from '../crypto.ts';
import { SESSION_TTL } from '../db/auth.ts';
import type { User } from '../db/users.ts';
import { MINUTE, prefsSchema } from '../domain.ts';
import { redraftReadyCards } from '../engine/pipeline.ts';
import { SCOPES } from '../google/api.ts';
import { describeError } from '../log.ts';
import { publishStatus } from '../views.ts';
import { clientAddress } from './glass.ts';
import { ApiError, rateLimiter, readJson } from './http.ts';

type Env = { Variables: { user: User; session: string } };

export const SESSION_COOKIE = 'aside_sess';

const asset = (name: string): string =>
  readFileSync(new URL(`../web/${name}`, import.meta.url), 'utf8');

const prefsBody = z.object({
  ...prefsSchema.shape,
  vipChatIds: z.array(z.number().int()).max(200).optional(),
});

export function setupRoutes(app: AppContext): Hono {
  const root = new Hono();
  const pairFailures = rateLimiter(5, 10 * MINUTE, app.now);
  const linkAttempts = rateLimiter(20, MINUTE, app.now);
  const secure = app.config.origin.startsWith('https://');
  const files = {
    html: asset('setup.html'),
    js: asset('setup.js'),
    css: asset('styles.css'),
    card: new Uint8Array(readFileSync(new URL('../web/card.png', import.meta.url))),
  };

  root.get('/', (c) => c.redirect('/setup'));

  root.get('/setup', (c) => {
    const token = c.req.query('t');
    if (token === undefined) {
      c.header('Cache-Control', 'no-store');
      return c.html(files.html);
    }
    if (!linkAttempts.take(clientAddress(c))) return c.redirect('/setup?expired=1');
    const userId = app.auth.consumeSetupToken(token, app.now());
    if (userId === null) return c.redirect('/setup#link-expired');
    setCookie(c, SESSION_COOKIE, app.auth.createSession(userId, app.now()), {
      httpOnly: true,
      secure,
      sameSite: 'Lax',
      path: '/',
      maxAge: SESSION_TTL / 1000,
    });
    // The token leaves the address bar immediately.
    return c.redirect('/setup');
  });

  root.get('/setup/app.js', (c) =>
    c.body(files.js, 200, { 'Content-Type': 'text/javascript; charset=utf-8' }),
  );
  root.get('/setup/styles.css', (c) =>
    c.body(files.css, 200, { 'Content-Type': 'text/css; charset=utf-8' }),
  );

  root.get('/setup/card.png', (c) => c.body(files.card, 200, { 'Content-Type': 'image/png' }));

  const session = createMiddleware<Env>(async (c, next) => {
    const id = getCookie(c, SESSION_COOKIE);
    const userId = id ? app.auth.sessionUser(id, app.now()) : null;
    const user = userId === null ? null : app.users.get(userId);
    if (!id || !user) throw new ApiError(401, 'unauthorized', 'Open a new setup link.');
    // CSRF: state-changing requests must come from this origin (SEC-07).
    if (
      c.req.method !== 'GET' &&
      !constantTimeEqual(c.req.header('origin') ?? '', app.config.origin)
    ) {
      throw new ApiError(403, 'forbidden', 'Request origin not allowed.');
    }
    c.set('user', user);
    c.set('session', id);
    c.header('Cache-Control', 'no-store');
    await next();
  });

  const api = new Hono<Env>();
  api.use('*', session);

  api.get('/state', (c) => {
    const user = c.get('user');
    const connection = app.users.activeConnection(user.id);
    const chats = app.cards.chats(user.id);
    return c.json({
      name: user.displayName,
      botUsername: app.config.botUsername,
      telegram: {
        connected: connection?.enabled ?? false,
        canReply: connection?.canReply ?? false,
        canRead: connection?.canRead ?? false,
        canDelete: connection?.canDeleteSent ?? false,
        chatsSeen: chats.length,
      },
      google: {
        available: app.oauth !== null,
        connected: app.calendar.connected(user.id),
        timeZone: app.users.google(user.id)?.calendarTz ?? null,
      },
      voice: { available: app.stt !== null },
      devices: app.auth
        .devices(user.id)
        .map((d) => ({ id: d.id, createdAt: d.createdAt, lastSeenAt: d.lastSeenAt })),
      prefs: user.prefs,
      chats: chats.map((ch) => ({ chatId: ch.chatId, name: ch.name ?? 'Contact', vip: ch.vip })),
    });
  });

  api.get('/chats', (c) =>
    c.json(
      app.cards
        .chats(c.get('user').id)
        .map((ch) => ({ chatId: ch.chatId, name: ch.name ?? 'Contact' })),
    ),
  );

  api.post('/pair', async (c) => {
    const user = c.get('user');
    const key = `${user.id}:${c.get('session')}`;
    if (pairFailures.blocked(key)) {
      throw new ApiError(429, 'rate_limited', 'Too many wrong codes. Wait ten minutes.');
    }
    const { code } = await readJson(c, z.object({ code: z.string().min(6).max(12) }));
    if (!app.auth.claimPairing(normalizePairingCode(code), user.id, app.now())) {
      pairFailures.take(key);
      throw new ApiError(404, 'not_found', 'That code is wrong or has expired.');
    }
    return c.json({ ok: true });
  });

  api.put('/prefs', async (c) => {
    const user = c.get('user');
    const { vipChatIds, ...prefs } = await readJson(c, prefsBody);
    const checked = prefsSchema.safeParse(prefs);
    if (!checked.success) {
      throw new ApiError(400, 'invalid_request', 'The work day must end after it starts.');
    }
    app.users.setPrefs(user.id, checked.data, app.now());
    if (vipChatIds) {
      const wanted = new Set(vipChatIds);
      for (const chat of app.cards.chats(user.id)) {
        app.cards.setVip(user.id, chat.chatId, wanted.has(chat.chatId));
      }
    }
    app.calendar.invalidate(user.id);
    // Open replies were worded with the old zone, clock and hours.
    redraftReadyCards(app, user.id);
    republishQueue(app, user.id);
    app.tasks.run('status', () => publishStatus(app, user.id));
    return c.json({ ok: true });
  });

  api.post('/devices/:id/revoke', (c) => {
    const user = c.get('user');
    if (!app.auth.revokeDevice(user.id, c.req.param('id'), app.now())) {
      throw new ApiError(404, 'not_found', 'Device not found.');
    }
    // Wakes open streams so a revoked device is cut off at once.
    app.tasks.run('status', () => publishStatus(app, user.id));
    return c.json({ ok: true });
  });

  api.post('/google/disconnect', async (c) => {
    const user = c.get('user');
    const revoked = await disconnectGoogle(app, user);
    redraftReadyCards(app, user.id);
    return c.json({ ok: true, revoked });
  });

  api.post('/delete', async (c) => {
    await readJson(c, z.object({ confirm: z.literal('DELETE') }));
    const revoked = await deleteAccount(app, c.get('user'));
    deleteCookie(c, SESSION_COOKIE, { path: '/' });
    return c.json({ ok: true, revoked, hint: REMOVE_BOT_HINT });
  });

  root.route('/api/setup', api);

  const browserSession = createMiddleware<Env>(async (c, next) => {
    const id = getCookie(c, SESSION_COOKIE);
    const userId = id ? app.auth.sessionUser(id, app.now()) : null;
    const user = userId === null ? null : app.users.get(userId);
    if (!id || !user) return c.redirect('/setup#link-expired');
    c.set('user', user);
    c.set('session', id);
    return next();
  });

  root.get('/auth/google/start', browserSession, (c) => {
    if (!app.oauth) return c.redirect('/setup#calendar-unavailable');
    const state = randomToken();
    const verifier = randomToken(48);
    app.auth.setOauth(c.get('session'), state, verifier);
    return c.redirect(app.oauth.authorizeUrl({ state, challenge: pkceChallenge(verifier) }));
  });

  root.get('/auth/google/callback', browserSession, async (c) => {
    const code = c.req.query('code');
    const state = c.req.query('state');
    const verifier = state ? app.auth.takeOauth(c.get('session'), state) : null;
    if (!app.oauth || !code || !verifier) return c.redirect('/setup#calendar-error');
    const user = c.get('user');
    try {
      const tokens = await app.oauth.exchange(code, verifier);
      const granted = new Set(tokens.scope.split(' '));
      // Google lets people untick scopes; both are required.
      if (!SCOPES.every((s) => granted.has(s))) return c.redirect('/setup#calendar-scopes');
      if (!tokens.refreshToken) return c.redirect('/setup#calendar-error');
      app.users.saveGoogle(
        user.id,
        {
          refreshToken: tokens.refreshToken,
          accessToken: tokens.accessToken,
          expiresAt: app.now() + tokens.expiresInSeconds * 1000,
          scopes: tokens.scope,
        },
        app.now(),
      );
      app.calendar.invalidate(user.id);
      redraftReadyCards(app, user.id);
      app.tasks.run('status', () => publishStatus(app, user.id));
      return c.redirect('/setup#calendar-ok');
    } catch (error) {
      app.log.warn({ err: describeError(error) }, 'google sign-in failed');
      return c.redirect('/setup#calendar-error');
    }
  });

  return root;
}
