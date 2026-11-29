/**
 * Replay mode (FR-REPLAY): the real engine and API with sample messages and no
 * external calls. It uses its own in-memory database and never touches live data.
 */
import { Hono } from 'hono';
import { z } from 'zod';
import { createApp } from '../app.ts';
import { buildContext } from '../build.ts';
import type { AppContext } from '../context.ts';
import { randomToken } from '../crypto.ts';
import { DAY, DEFAULT_PREFS, HOUR, MINUTE } from '../domain.ts';
import { ingestMessage } from '../engine/ingest.ts';
import { roundUp } from '../engine/time.ts';
import { createLogger } from '../log.ts';
import { readJson } from '../routes/http.ts';
import { recover, startScheduler, tickMeetings, tickPromises } from '../scheduler.ts';
import { listen } from '../serve.ts';
import {
  REPLAY_CONNECTION,
  REPLAY_TG_USER,
  replayCalendar,
  replayStt,
  replayTelegram,
  spokenClock,
  type ReplayCalendar,
  type SentSample,
} from './ports.ts';

const AUTOPLAY_EVERY = 4_000;

export interface ReplayMessage {
  chatId: number;
  name: string;
  text: string;
}

export function replayScript(now: number, tz: string): ReplayMessage[] {
  const free = roundUp(now + HOUR, 30);
  const busy = roundUp(now + 20 * MINUTE, 15) + 2 * HOUR;
  return [
    {
      chatId: 2001,
      name: 'Ada Okafor',
      text: `Can we jump on a call at ${spokenClock(free, tz)}?`,
    },
    { chatId: 2002, name: 'Tunde Bello', text: 'Did you see the contract I sent over?' },
    { chatId: 2003, name: 'Maria Santos', text: `Are you free at ${spokenClock(busy, tz)}?` },
    { chatId: 2004, name: 'Kemi', text: 'FYI the deck is uploaded.' },
  ];
}

export interface Replay {
  app: AppContext;
  calendar: ReplayCalendar;
  server: Hono;
  sent: SentSample[];
  inject(index: number): void;
  autoplay(): () => void;
}

export function createReplay(options: {
  version: string;
  port: number;
  tz: string;
  pairDelayMs: number;
  logLevel: string;
}): Replay {
  const now = Date.now;
  const sent: SentSample[] = [];
  const calendar = replayCalendar(options.tz, now);
  let userId = 0;

  const app: AppContext = buildContext({
    config: {
      origin: `http://localhost:${options.port}`,
      botUsername: 'replay_bot',
      version: options.version,
      replay: true,
      webhook: null,
      onPairingStarted: (code) => {
        setTimeout(() => app.auth.claimPairing(code, userId, now()), options.pairDelayMs).unref();
      },
    },
    databasePath: ':memory:',
    dataKey: Buffer.from(randomToken(32), 'base64url').toString('base64'),
    log: createLogger(options.logLevel),
    ports: {
      telegram: replayTelegram(sent),
      calendarApi: calendar,
      oauth: null,
      llm: null,
      stt: replayStt,
    },
  });

  const user = app.users.upsert(
    { tgUserId: REPLAY_TG_USER, username: 'replay', displayName: 'Replay User' },
    now(),
  );
  userId = user.id;
  // Sample slots must exist whenever the replay is run.
  app.users.setPrefs(
    userId,
    {
      ...DEFAULT_PREFS,
      workDays: [0, 1, 2, 3, 4, 5, 6],
      workStart: '00:00',
      workEnd: '23:59',
      tzOverride: options.tz,
    },
    now(),
  );
  const connection = {
    id: REPLAY_CONNECTION,
    userId,
    userChatId: REPLAY_TG_USER,
    enabled: true,
    canReply: true,
    canRead: true,
    canDeleteSent: true,
  };
  app.users.saveConnection(connection, now());
  app.users.saveGoogle(
    userId,
    {
      refreshToken: 'replay-no-token',
      accessToken: 'replay-no-token',
      expiresAt: now() + 3650 * DAY,
      scopes: 'replay',
    },
    now(),
  );

  let messageId = 100;
  let position = 0;
  const inject = (index: number): void => {
    const script = replayScript(now(), options.tz);
    const message = script[index % script.length];
    const owner = app.users.get(userId);
    if (!message || !owner) return;
    messageId += 1;
    ingestMessage(app, owner, connection, {
      chatId: message.chatId,
      messageId,
      senderName: message.name,
      senderHandle: null,
      text: message.text,
      sticker: false,
      sentAt: now(),
    });
  };

  const extra = new Hono();
  extra.get('/v1/replay/log', (c) => c.json({ replay: true, sent }));
  extra.post('/v1/replay/inject', async (c) => {
    const { index } = await readJson(c, z.object({ index: z.number().int().min(0).max(100) }));
    inject(index);
    return c.json({ ok: true });
  });
  extra.post('/v1/replay/end-meeting', async (c) => {
    calendar.endCurrentMeeting();
    app.calendar.invalidate(userId);
    app.users.setForced(userId, null, null);
    // Bring promises forward so the after-meeting flow can be seen at once.
    app.db.prepare(`UPDATE promises SET due_at = ? WHERE status = 'open'`).run(now() - 1000);
    await tickMeetings(app);
    tickPromises(app);
    return c.json({ ok: true });
  });

  return {
    app,
    calendar,
    sent,
    inject,
    server: createApp(app, { extra }),
    autoplay() {
      const timer = setInterval(() => {
        const idle = app.cards.open(userId).length === 0;
        const paired = app.auth.devices(userId).length > 0;
        if (idle && paired && position < replayScript(now(), options.tz).length) {
          inject(position);
          position += 1;
        }
      }, AUTOPLAY_EVERY);
      return () => clearInterval(timer);
    },
  };
}

export function startReplay(version: string): void {
  const port = Number(process.env.PORT ?? 8787);
  const replay = createReplay({
    version,
    port,
    tz: process.env.REPLAY_TZ ?? Intl.DateTimeFormat().resolvedOptions().timeZone,
    pairDelayMs: Number(process.env.REPLAY_PAIR_DELAY_MS ?? 3_000),
    logLevel: process.env.LOG_LEVEL ?? 'info',
  });
  recover(replay.app);
  const stopScheduler = startScheduler(replay.app);
  const stopAutoplay = process.env.REPLAY_AUTOPLAY === '0' ? () => {} : replay.autoplay();
  replay.app.log.info('REPLAY MODE: sample data only, no Telegram or Google calls');
  // Sample data needs no network exposure.
  listen(
    replay.app,
    replay.server,
    { port, hostname: process.env.HOST ?? 'localhost' },
    async () => {
      stopScheduler();
      stopAutoplay();
    },
  );
}
