/** The glasses API (PRD 12.1, 13). Every resource is resolved for the device's user. */
import { getConnInfo } from '@hono/node-server/conninfo';
import { Hono, type Context } from 'hono';
import { bodyLimit } from 'hono/body-limit';
import { cors } from 'hono/cors';
import { createMiddleware } from 'hono/factory';
import { streamSSE } from 'hono/streaming';
import { z } from 'zod';
import { VOICE } from '@aside/shared';
import { actOnCard } from '../actions/act.ts';
import { markCardRead, muteChat, setMeetingMode, setVip } from '../actions/chat.ts';
import { actOnPromise } from '../actions/promise.ts';
import { unsendLast } from '../actions/unsend.ts';
import { draftVoiceReply, VoiceError } from '../actions/voice.ts';
import type { AppContext } from '../context.ts';
import type { Device } from '../db/auth.ts';
import type { User } from '../db/users.ts';
import { MINUTE } from '../domain.ts';
import { refreshStatus, snapshot } from '../views.ts';
import { ApiError, rateLimiter, readJson } from './http.ts';

type Env = { Variables: { user: User; device: Device } };

const PING_MS = 15_000;
const POLL_HOLD_MS = 25_000;
const SEEN_EVERY = MINUTE;

const actBody = z.object({
  chipId: z.string().min(1).max(40),
  clientActionId: z.uuid(),
});
const muteBody = z.object({ minutes: z.number().int().min(1).max(1440) });
const vipBody = z.object({ vip: z.boolean() });
const meetingBody = z.object({
  on: z.boolean(),
  minutes: z.number().int().min(5).max(480),
});

export function clientAddress(c: Context): string {
  // The reverse proxy appends the real client address as the last entry.
  const forwarded = c.req.header('x-forwarded-for')?.split(',').at(-1)?.trim();
  if (forwarded) return forwarded;
  try {
    return getConnInfo(c).remote.address ?? 'unknown';
  } catch {
    return 'unknown';
  }
}

function cursorOf(c: Context): number {
  const raw = c.req.header('last-event-id') ?? c.req.query('cursor') ?? '0';
  const value = Number(raw);
  if (!Number.isSafeInteger(value) || value < 0) {
    throw new ApiError(400, 'invalid_request', 'Invalid cursor.');
  }
  return value;
}

/** Resolves when the bus wakes this user, the timeout passes or the signal aborts. */
function nextWake(app: AppContext, userId: number, ms: number, signal: AbortSignal) {
  let unsubscribe = (): void => {};
  let timer: NodeJS.Timeout | undefined;
  const promise = new Promise<void>((resolve) => {
    const done = (): void => {
      unsubscribe();
      clearTimeout(timer);
      signal.removeEventListener('abort', done);
      resolve();
    };
    unsubscribe = app.bus.subscribe(userId, done);
    timer = setTimeout(done, ms);
    signal.addEventListener('abort', done);
    if (signal.aborted || app.bus.closed) done();
  });
  return promise;
}

export function glassRoutes(app: AppContext): Hono {
  const root = new Hono();
  const pairLimit = rateLimiter(10, MINUTE, app.now);
  const statusLimit = rateLimiter(120, MINUTE, app.now);
  const actLimit = rateLimiter(30, MINUTE, app.now);
  const voiceLimit = rateLimiter(10, MINUTE, app.now);

  root.use(
    '/v1/*',
    cors({
      origin: '*',
      allowHeaders: ['Authorization', 'Content-Type', 'Idempotency-Key', 'Last-Event-ID'],
      allowMethods: ['GET', 'POST', 'OPTIONS'],
      maxAge: 600,
    }),
  );

  root.post('/v1/pair/start', (c) => {
    if (!pairLimit.take(clientAddress(c))) {
      throw new ApiError(429, 'rate_limited', 'Too many pairing attempts. Wait a minute.');
    }
    const pairing = app.auth.startPairing(app.now());
    app.config.onPairingStarted?.(pairing.code);
    return c.json({
      ...pairing,
      setupUrl: `${app.config.origin}/setup`,
      botUsername: app.config.botUsername,
    });
  });

  root.get('/v1/pair/status', (c) => {
    if (!statusLimit.take(clientAddress(c))) {
      throw new ApiError(429, 'rate_limited', 'Slow down.');
    }
    const result = app.auth.collectPairing(c.req.query('pairingId') ?? '', app.now());
    if (result.state === 'expired') throw new ApiError(410, 'expired', 'Pairing code expired.');
    return c.json(result);
  });

  const authed = createMiddleware<Env>(async (c, next) => {
    const token = /^Bearer ([A-Za-z0-9_-]{20,100})$/.exec(c.req.header('authorization') ?? '')?.[1];
    const device = token ? app.auth.deviceByToken(token) : null;
    const user = device && app.users.get(device.userId);
    if (!device || !user) throw new ApiError(401, 'unauthorized', 'Pair this device again.');
    if (app.now() - (device.lastSeenAt ?? 0) > SEEN_EVERY) {
      app.auth.touchDevice(device.id, app.now());
    }
    c.set('user', user);
    c.set('device', device);
    await next();
  });

  const glass = new Hono<Env>();
  glass.use('*', authed);

  const limited = createMiddleware<Env>(async (c, next) => {
    if (!actLimit.take(c.get('device').id)) {
      throw new ApiError(429, 'rate_limited', 'Too many actions. Wait a moment.');
    }
    await next();
  });

  glass.get('/state', async (c) => {
    const state = await snapshot(app, c.get('user').id);
    if (!state) throw new ApiError(401, 'unauthorized', 'Pair this device again.');
    return c.json(state);
  });

  glass.get('/stream', (c) => {
    const user = c.get('user');
    const device = c.get('device');
    let cursor = cursorOf(c);
    // Stops proxies from holding frames back.
    c.header('X-Accel-Buffering', 'no');
    return streamSSE(c, async (stream) => {
      const abort = new AbortController();
      stream.onAbort(() => abort.abort());
      await stream.writeSSE({ event: 'ping', data: '{}' });
      // A reconnecting device gets the present status even if nothing changed since.
      // The frame has no id, so the cursor is unaffected.
      const fresh = await refreshStatus(app, user.id);
      if (fresh) {
        await stream.writeSSE({ event: 'status.update', data: JSON.stringify(fresh.status) });
      }
      while (!abort.signal.aborted && !app.bus.closed) {
        const wake = nextWake(app, user.id, PING_MS, abort.signal);
        const events = app.bus.after(user.id, cursor);
        for (const e of events) {
          await stream.writeSSE({
            id: String(e.seq),
            event: e.type,
            data: JSON.stringify(e.data),
          });
          cursor = e.seq;
        }
        if (!app.auth.isDeviceActive(device.id)) {
          await stream.writeSSE({ event: 'device.revoked', data: '{}' });
          break;
        }
        if (events.length > 0) continue;
        await wake;
        if (!abort.signal.aborted && app.bus.after(user.id, cursor).length === 0) {
          await stream.writeSSE({ event: 'ping', data: '{}' });
        }
      }
    });
  });

  glass.get('/poll', async (c) => {
    const user = c.get('user');
    const cursor = cursorOf(c);
    const wake = nextWake(app, user.id, POLL_HOLD_MS, c.req.raw.signal);
    let events = app.bus.after(user.id, cursor);
    if (events.length === 0) {
      await wake;
      events = app.bus.after(user.id, cursor);
    }
    return c.json({ events, cursor: events.at(-1)?.seq ?? cursor });
  });

  glass.post('/cards/:id/act', limited, async (c) => {
    const body = await readJson(c, actBody);
    return c.json(
      await actOnCard(app, c.get('user'), c.req.param('id'), body.chipId, body.clientActionId),
    );
  });

  // Voice confirmations are ordinary card actions on the drafted chip.
  glass.post('/voice/:cardId/act', limited, async (c) => {
    const body = await readJson(c, actBody);
    return c.json(
      await actOnCard(app, c.get('user'), c.req.param('cardId'), body.chipId, body.clientActionId),
    );
  });

  glass.post('/promises/:id/act', limited, async (c) => {
    const body = await readJson(c, actBody);
    return c.json(
      await actOnPromise(app, c.get('user'), c.req.param('id'), body.chipId, body.clientActionId),
    );
  });

  glass.post('/cards/:id/read', limited, async (c) => {
    await markCardRead(app, c.get('user'), c.req.param('id'));
    return c.json({ ok: true });
  });

  const chatId = (value: string): number => {
    const id = Number(value);
    if (!Number.isSafeInteger(id)) throw new ApiError(400, 'invalid_request', 'Invalid chat.');
    return id;
  };

  glass.post('/chats/:chatId/mute', limited, async (c) => {
    const { minutes } = await readJson(c, muteBody);
    await muteChat(app, c.get('user'), chatId(c.req.param('chatId')), minutes);
    return c.json({ ok: true });
  });

  glass.post('/chats/:chatId/vip', limited, async (c) => {
    const { vip } = await readJson(c, vipBody);
    await setVip(app, c.get('user'), chatId(c.req.param('chatId')), vip);
    return c.json({ ok: true });
  });

  glass.post('/unsend-last', limited, async (c) => c.json(await unsendLast(app, c.get('user'))));

  glass.post('/meeting-mode', limited, async (c) => {
    const { on, minutes } = await readJson(c, meetingBody);
    await setMeetingMode(app, c.get('user'), on, minutes);
    return c.json({ ok: true });
  });

  glass.post(
    '/voice',
    bodyLimit({
      maxSize: VOICE.maxBytes,
      onError: () => {
        throw new ApiError(413, 'audio_too_long', 'Recording is too long.');
      },
    }),
    async (c) => {
      if (!voiceLimit.take(c.get('device').id)) {
        throw new ApiError(429, 'rate_limited', 'Too many recordings. Wait a moment.');
      }
      if (!c.req.header('content-type')?.startsWith('application/octet-stream')) {
        throw new ApiError(400, 'invalid_request', 'Expected raw PCM audio.');
      }
      const pcm = new Uint8Array(await c.req.arrayBuffer());
      if (pcm.length > VOICE.maxBytes) {
        throw new ApiError(413, 'audio_too_long', 'Recording is too long.');
      }
      if (pcm.length < VOICE.minBytes || pcm.length % 2 !== 0) {
        throw new ApiError(400, 'too_short', 'Too short.');
      }
      try {
        return c.json(await draftVoiceReply(app, c.get('user'), c.req.query('cardId') ?? '', pcm));
      } catch (error) {
        if (error instanceof VoiceError)
          throw new ApiError(error.status, error.code, error.message);
        throw error;
      }
    },
  );

  root.route('/v1/glass', glass);
  return root;
}
