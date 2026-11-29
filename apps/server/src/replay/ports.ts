/**
 * In-memory stand-ins used only by replay mode. They make no network calls, and
 * everything they produce is recognisably sample data.
 */
import { HOUR, MINUTE, type Interval } from '../domain.ts';
import { fromLocal, toLocal, roundUp } from '../engine/time.ts';
import type { CalendarApi, CalendarEvent } from '../google/api.ts';
import type { SttPort } from '../stt/deepgram.ts';
import type { TelegramPort } from '../telegram/port.ts';

export const REPLAY_TG_USER = 1_000;
export const REPLAY_CONNECTION = 'replay-connection';
export const REPLAY_MEET_LINK = 'https://meet.example/replay-sample';

export interface SentSample {
  chatId: number;
  text: string;
  at: number;
}

export function replayTelegram(sent: SentSample[]): TelegramPort {
  let id = 90_000;
  return {
    async send(message) {
      sent.push({ chatId: message.chatId, text: message.text, at: Date.now() });
      id += 1;
      return id;
    },
    async markRead() {},
    async deleteSent() {},
    async getConnection(connectionId) {
      return {
        id: connectionId,
        tgUserId: REPLAY_TG_USER,
        username: 'replay',
        name: 'Replay User',
        userChatId: REPLAY_TG_USER,
        enabled: true,
        canReply: true,
        canRead: true,
        canDeleteSent: true,
      };
    },
    async notify() {},
    async answerCallback() {},
  };
}

export interface ReplayCalendar extends CalendarApi {
  endCurrentMeeting(): void;
}

export function replayCalendar(tz: string, now: () => number): ReplayCalendar {
  const events = new Map<string, CalendarEvent>();
  let next = 1;
  const add = (event: Omit<CalendarEvent, 'id'>): CalendarEvent => {
    const stored = { id: `sample${next++}`, ...event };
    events.set(stored.id, stored);
    return stored;
  };
  const timed = (summary: string, start: number, end: number): Omit<CalendarEvent, 'id'> => ({
    summary,
    start: { dateTime: new Date(start).toISOString() },
    end: { dateTime: new Date(end).toISOString() },
  });

  // A meeting in progress, and one later block to produce a busy answer.
  const started = roundUp(now(), 5) - 20 * MINUTE;
  const meetingEnd = roundUp(now() + 20 * MINUTE, 15);
  const current = add(timed('Partner call', started, meetingEnd));
  add(timed('Design review', meetingEnd + 2 * HOUR, meetingEnd + 3 * HOUR));

  const span = (e: CalendarEvent): Interval => ({
    start: Date.parse(e.start?.dateTime ?? ''),
    end: Date.parse(e.end?.dateTime ?? ''),
  });
  const within = (from: number, to: number): CalendarEvent[] =>
    [...events.values()].filter((e) => span(e).start < to && span(e).end > from);

  return {
    endCurrentMeeting() {
      const event = events.get(current.id);
      if (event) event.end = { dateTime: new Date(now() - 1000).toISOString() };
    },
    async freeBusy(_token, from, to) {
      return within(from, to)
        .filter((e) => e.transparency !== 'transparent')
        .map(span);
    },
    async list(_token, from, to) {
      return { timeZone: tz, items: within(from, to) };
    },
    async insert(_token, body, { conference }) {
      const event = body as Omit<CalendarEvent, 'id'>;
      return add({
        ...event,
        ...(conference
          ? {
              conferenceData: {
                createRequest: { status: { statusCode: 'success' } },
                entryPoints: [{ entryPointType: 'video', uri: REPLAY_MEET_LINK }],
              },
            }
          : {}),
      });
    },
    async get(_token, id) {
      const event = events.get(id);
      if (!event) throw new Error('sample event not found');
      return event;
    },
    async patch(_token, id, body) {
      const event = events.get(id);
      if (event) Object.assign(event, body);
    },
    async remove(_token, id) {
      events.delete(id);
    },
  };
}

export const replayStt: SttPort = {
  async transcribe() {
    return 'Tell them tomorrow at 11 works better';
  },
};

/** "3:30pm" for a time today, in the replay zone. */
export function spokenClock(ms: number, tz: string): string {
  const { hour, minute } = toLocal(ms, tz);
  const h = hour % 12 === 0 ? 12 : hour % 12;
  const mm = minute === 0 ? '' : `:${String(minute).padStart(2, '0')}`;
  return `${h}${mm}${hour < 12 ? 'am' : 'pm'}`;
}

export function tomorrowAt(now: number, tz: string, hour: number): number {
  const t = toLocal(now, tz);
  return fromLocal(t.year, t.month, t.day + 1, hour, 0, tz);
}
