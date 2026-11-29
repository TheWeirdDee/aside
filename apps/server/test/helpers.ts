/**
 * A real server wired to fake external services. The scenario is the PRD's:
 * Monday 30 Nov 2026, 14:05 in Lagos, in a partner call until 14:30.
 */
import { randomBytes, randomUUID } from 'node:crypto';
import type { Message, Update } from 'grammy/types';
import { createApp } from '../src/app.ts';
import { buildContext } from '../src/build.ts';
import type { AppContext } from '../src/context.ts';
import { MINUTE, type Interval } from '../src/domain.ts';
import type { CalendarApi, CalendarEvent, GoogleOAuth } from '../src/google/api.ts';
import { GoogleError } from '../src/google/api.ts';
import type { LlmPort } from '../src/llm/claude.ts';
import { createLogger } from '../src/log.ts';
import type { SttPort } from '../src/stt/deepgram.ts';
import { TelegramError, type ConnectionInfo, type TelegramPort } from '../src/telegram/port.ts';
import { processUpdate } from '../src/telegram/updates.ts';

export const TZ = 'Africa/Lagos';
/** 14:05 in Lagos. */
export const NOW = Date.UTC(2026, 10, 30, 13, 5);
export const at = (hour: number, minute = 0, day = 30): number =>
  Date.UTC(2026, 10, day, hour - 1, minute);

export const OWNER = 500;
export const ADA = 900;
export const CONNECTION = 'bc_test';
export const MEET = 'https://meet.google.com/abc-defg-hij';

export interface SentMessage {
  connectionId: string;
  chatId: number;
  text: string;
  replyTo: number | null;
}

export function fakeTelegram() {
  const sent: SentMessage[] = [];
  const read: Array<[string, number, number]> = [];
  const deleted: Array<[string, number[]]> = [];
  const notices: Array<{ chatId: number; text: string; url?: string; choices?: string[] }> = [];
  const failures: TelegramError[] = [];
  let nextId = 7000;
  let connection: ConnectionInfo = {
    id: CONNECTION,
    tgUserId: OWNER,
    username: 'owner',
    name: 'George Owner',
    userChatId: OWNER,
    enabled: true,
    canReply: true,
    canRead: true,
    canDeleteSent: true,
  };
  const port: TelegramPort = {
    async send(message) {
      const failure = failures.shift();
      if (failure) throw failure;
      sent.push(message);
      nextId += 1;
      return nextId;
    },
    async markRead(connectionId, chatId, messageId) {
      read.push([connectionId, chatId, messageId]);
    },
    async deleteSent(connectionId, ids) {
      deleted.push([connectionId, ids]);
    },
    async getConnection(id) {
      if (id !== connection.id) throw new TelegramError('rejected', 'connection not found');
      return connection;
    },
    async notify(chatId, text, buttons) {
      notices.push({
        chatId,
        text,
        ...(buttons?.link ? { url: buttons.link.url } : {}),
        ...(buttons?.choices ? { choices: buttons.choices.map((c) => c.data) } : {}),
      });
    },
    async answerCallback() {},
  };
  return {
    port,
    sent,
    read,
    deleted,
    notices,
    failNext: (error: TelegramError) => failures.push(error),
    setConnection: (patch: Partial<ConnectionInfo>) => {
      connection = { ...connection, ...patch };
    },
  };
}

export function fakeCalendar(clock: { now: number }) {
  const events = new Map<string, CalendarEvent>();
  const inserted: Array<Record<string, unknown>> = [];
  const patched: Array<[string, unknown]> = [];
  const removed: string[] = [];
  const state = {
    busy: [] as Interval[],
    tz: TZ,
    /** How many polls before the Meet link is ready; Infinity means never. */
    meetAfterPolls: 0,
    failFreeBusy: null as GoogleError | null,
    failInsert: null as GoogleError | null,
  };
  let next = 1;
  let polls = 0;
  const timed = (start: number, end: number) => ({
    start: { dateTime: new Date(start).toISOString() },
    end: { dateTime: new Date(end).toISOString() },
  });
  const addEvent = (summary: string, start: number, end: number, extra = {}): string => {
    const id = `ev${next++}`;
    events.set(id, { id, summary, ...timed(start, end), ...extra });
    return id;
  };
  const ready = (event: CalendarEvent): CalendarEvent => ({
    ...event,
    conferenceData: {
      createRequest: { status: { statusCode: 'success' } },
      entryPoints: [{ entryPointType: 'video', uri: MEET }],
    },
  });
  const span = (e: CalendarEvent): Interval => ({
    start: Date.parse(e.start?.dateTime ?? ''),
    end: Date.parse(e.end?.dateTime ?? ''),
  });
  const api: CalendarApi = {
    async freeBusy(_t, from, to) {
      if (state.failFreeBusy) throw state.failFreeBusy;
      return [
        ...state.busy,
        ...[...events.values()].filter((e) => e.transparency !== 'transparent').map(span),
      ].filter((i) => i.start < to && i.end > from);
    },
    async list(_t, from, to) {
      return {
        timeZone: state.tz,
        items: [...events.values()].filter((e) => span(e).start < to && span(e).end > from),
      };
    },
    async insert(_t, body, { conference }) {
      if (state.failInsert) throw state.failInsert;
      const event = body as Record<string, unknown>;
      inserted.push(event);
      const id = `ev${next++}`;
      const stored = { id, ...event } as CalendarEvent;
      events.set(id, stored);
      if (!conference) return stored;
      polls = 0;
      return state.meetAfterPolls === 0
        ? ready(stored)
        : { ...stored, conferenceData: { createRequest: { status: { statusCode: 'pending' } } } };
    },
    async get(_t, id) {
      const event = events.get(id);
      if (!event) throw new GoogleError(404, 'notFound');
      polls += 1;
      return polls >= state.meetAfterPolls
        ? ready(event)
        : { ...event, conferenceData: { createRequest: { status: { statusCode: 'pending' } } } };
    },
    async patch(_t, id, body) {
      patched.push([id, body]);
    },
    async remove(_t, id) {
      removed.push(id);
      events.delete(id);
    },
  };
  // The partner call in progress at NOW.
  const current = addEvent('Partner call', clock.now - 5 * MINUTE, clock.now + 25 * MINUTE);
  return {
    api,
    state,
    events,
    inserted,
    patched,
    removed,
    addEvent,
    endCurrent: () => events.delete(current),
  };
}

export const fakeOAuth: GoogleOAuth = {
  authorizeUrl: ({ state, challenge }) =>
    `https://accounts.google.test/auth?state=${state}&code_challenge=${challenge}`,
  async exchange() {
    return {
      accessToken: 'access-1',
      refreshToken: 'refresh-1',
      expiresInSeconds: 3600,
      scope:
        'https://www.googleapis.com/auth/calendar.events https://www.googleapis.com/auth/calendar.freebusy',
    };
  },
  async refresh() {
    return { accessToken: 'access-2', refreshToken: null, expiresInSeconds: 3600, scope: '' };
  },
  async revoke() {},
};

export interface Options {
  llm?: LlmPort | null;
  stt?: SttPort | null;
  oauth?: GoogleOAuth | null;
  calendar?: boolean;
  logs?: string[];
}

export function setup(options: Options = {}) {
  const clock = { now: NOW };
  const telegram = fakeTelegram();
  const calendar = fakeCalendar(clock);
  const lines = options.logs;
  const app: AppContext = buildContext({
    config: {
      origin: 'https://aside.example',
      botUsername: 'aside_test_bot',
      version: 'test',
      replay: false,
      webhook: { secret: 'header-secret-0123456789', pathSecret: 'path-secret-0123456789' },
    },
    databasePath: ':memory:',
    dataKey: randomBytes(32).toString('base64'),
    log: lines
      ? createLogger('debug', { write: (line: string) => void lines.push(line) })
      : createLogger('silent'),
    now: () => clock.now,
    ports: {
      telegram: telegram.port,
      calendarApi: calendar.api,
      oauth: options.oauth === undefined ? fakeOAuth : options.oauth,
      llm: options.llm ?? null,
      stt: options.stt ?? null,
    },
  });
  const server = createApp(app);

  const user = app.users.upsert(
    { tgUserId: OWNER, username: 'owner', displayName: 'George Owner' },
    clock.now,
  );
  app.users.saveConnection(
    {
      id: CONNECTION,
      userId: user.id,
      userChatId: OWNER,
      enabled: true,
      canReply: true,
      canRead: true,
      canDeleteSent: true,
    },
    clock.now,
  );
  if (options.calendar !== false) {
    app.users.saveGoogle(
      user.id,
      {
        refreshToken: 'refresh-0',
        accessToken: 'access-0',
        expiresAt: clock.now + 365 * 24 * 60 * MINUTE,
        scopes: 'x',
      },
      clock.now,
    );
  }

  let updateId = 1;
  let messageId = 100;

  const message = (
    text: string | null,
    over: Omit<Partial<Message>, 'from' | 'chat'> & {
      from?: number;
      chat?: number;
      name?: string;
      bot?: boolean;
    } = {},
  ): Message => {
    const { from = ADA, chat = ADA, name = 'Ada Okafor', bot = false, ...rest } = over;
    messageId += 1;
    const [first = name, ...others] = name.split(' ');
    return {
      message_id: messageId,
      date: Math.floor(clock.now / 1000),
      business_connection_id: CONNECTION,
      chat: { id: chat, type: 'private', first_name: first },
      from: { id: from, is_bot: bot, first_name: first, last_name: others.join(' ') },
      ...(text === null ? {} : { text }),
      ...rest,
    };
  };

  const deliver = async (update: Omit<Update, 'update_id'>): Promise<number> => {
    updateId += 1;
    await processUpdate(app, { update_id: updateId, ...update });
    await app.tasks.idle();
    return updateId;
  };

  /** Delivers an incoming message and returns its card once drafted. */
  const receive = async (text: string, over: Parameters<typeof message>[1] = {}) => {
    const m = message(text, over);
    await deliver({ business_message: m as Update['business_message'] });
    const card = app.cards.byMessage(CONNECTION, m.chat.id, m.message_id);
    return card!;
  };

  const pairDevice = (userId = user.id): string => {
    const pairing = app.auth.startPairing(clock.now);
    app.auth.claimPairing(pairing.code, userId, clock.now);
    const result = app.auth.collectPairing(pairing.pairingId, clock.now);
    if (result.state !== 'claimed') throw new Error('pairing failed');
    return result.deviceToken;
  };

  const request = (path: string, init: RequestInit & { token?: string } = {}) => {
    const { token, headers, ...rest } = init;
    return server.request(path, {
      ...rest,
      headers: {
        ...(token ? { Authorization: `Bearer ${token}` } : {}),
        ...(headers as Record<string, string> | undefined),
      },
    });
  };

  const post = (path: string, token: string, body: unknown = {}) =>
    request(path, {
      method: 'POST',
      token,
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });

  return {
    app,
    server,
    clock,
    telegram,
    calendar,
    user: () => app.users.get(user.id)!,
    userId: user.id,
    message,
    deliver,
    receive,
    pairDevice,
    request,
    post,
    actionId: () => randomUUID(),
  };
}

export type Harness = ReturnType<typeof setup>;

/** Reads a JSON body as the type the test expects. */
export async function json<T>(response: Response | Promise<Response>): Promise<T> {
  return (await (await response).json()) as T;
}

export interface ErrorBody {
  error: { code: string; message: string };
}
