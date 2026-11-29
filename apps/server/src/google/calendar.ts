/**
 * Calendar behaviour on top of the REST client: token refresh, cached context
 * (FR-CAL-02/03), booking with Meet (FR-CAL-04) and promise reminders (FR-CAL-06).
 */
import type { UsersRepo, User } from '../db/users.ts';
import { DAY, HOUR, MINUTE, type CalendarContext, type CurrentEvent } from '../domain.ts';
import { mergeIntervals, overlapsBusy, BUFFER } from '../engine/slots.ts';
import { GoogleError, type CalendarApi, type CalendarEvent, type GoogleOAuth } from './api.ts';

const CACHE_MS = MINUTE;
const REMINDER_MINS = 10;

export class CalendarDisconnected extends Error {
  constructor() {
    super('calendar disconnected');
    this.name = 'CalendarDisconnected';
  }
}

export interface CalendarService {
  connected(userId: number): boolean;
  /** Throws CalendarDisconnected, or GoogleError when Google cannot be reached. */
  context(user: User): Promise<CalendarContext>;
  invalidate(userId: number): void;
  /** Fresh free/busy check, never cached (FR-ACT-02). */
  isStillFree(user: User, start: number, end: number, tz: string): Promise<boolean>;
  createMeeting(
    userId: number,
    meeting: { with: string; start: number; end: number; tz: string; requestId: string },
  ): Promise<CalendarEvent>;
  waitForMeetLink(userId: number, event: CalendarEvent, timeoutMs: number): Promise<string | null>;
  createReminder(
    userId: number,
    reminder: { counterpart: string; dueAt: number; tz: string },
  ): Promise<string>;
  moveReminder(userId: number, eventId: string, dueAt: number, tz: string): Promise<void>;
  deleteEvent(userId: number, eventId: string): Promise<void>;
}

export function meetLink(event: CalendarEvent): string | null {
  const data = event.conferenceData;
  const status = data?.createRequest?.status?.statusCode;
  if (status && status !== 'success') return null;
  return data?.entryPoints?.find((e) => e.entryPointType === 'video')?.uri ?? null;
}

/** Events that occupy the user: timed, opaque and not declined (FR-CAL-03). */
function meetings(events: readonly CalendarEvent[]): CurrentEvent[] {
  return events.flatMap((e) => {
    const start = e.start?.dateTime ? Date.parse(e.start.dateTime) : NaN;
    const end = e.end?.dateTime ? Date.parse(e.end.dateTime) : NaN;
    const declined = e.attendees?.some((a) => a.self && a.responseStatus === 'declined');
    if (Number.isNaN(start) || Number.isNaN(end)) return [];
    if (e.status === 'cancelled' || e.transparency === 'transparent' || declined) return [];
    return [{ title: e.summary ?? null, start, end }];
  });
}

export function nextEvent(events: readonly CalendarEvent[], now: number): CurrentEvent | null {
  const later = meetings(events).filter((m) => m.start > now);
  return later.sort((a, b) => a.start - b.start)[0] ?? null;
}

/** The meeting happening now. */
export function currentEvent(events: readonly CalendarEvent[], now: number): CurrentEvent | null {
  const active = meetings(events).filter((m) => m.start <= now && now < m.end);
  // With overlapping meetings, the user is busy until the last one ends.
  return active.sort((a, b) => b.end - a.end)[0] ?? null;
}

const dateTime = (ms: number, tz: string): { dateTime: string; timeZone: string } => ({
  dateTime: new Date(ms).toISOString(),
  timeZone: tz,
});

export function createCalendarService(deps: {
  users: UsersRepo;
  api: CalendarApi;
  /** Null when Google credentials are not configured on this server. */
  oauth: GoogleOAuth | null;
  now: () => number;
  onDisconnected: (userId: number) => void;
}): CalendarService {
  const { users, api, oauth, now } = deps;
  const cache = new Map<number, { at: number; value: CalendarContext }>();
  const refreshing = new Map<number, Promise<string>>();

  const disconnect = (userId: number): CalendarDisconnected => {
    users.markGoogleRevoked(userId, now());
    cache.delete(userId);
    deps.onDisconnected(userId);
    return new CalendarDisconnected();
  };

  const refresh = async (userId: number, refreshToken: string): Promise<string> => {
    if (!oauth) throw new CalendarDisconnected();
    try {
      const tokens = await oauth.refresh(refreshToken);
      users.saveAccessToken(
        userId,
        tokens.accessToken,
        now() + tokens.expiresInSeconds * 1000,
        now(),
      );
      return tokens.accessToken;
    } catch (error) {
      if (error instanceof GoogleError && error.reason === 'invalid_grant')
        throw disconnect(userId);
      throw error;
    }
  };

  const accessToken = async (userId: number, force: boolean): Promise<string> => {
    const account = users.google(userId);
    if (!account || account.status !== 'ok') throw new CalendarDisconnected();
    const fresh = (account.accessExpiresAt ?? 0) - MINUTE > now();
    if (!force && fresh && account.accessToken) return account.accessToken;
    // Concurrent callers share one refresh.
    let pending = refreshing.get(userId);
    if (!pending) {
      pending = refresh(userId, account.refreshToken).finally(() => refreshing.delete(userId));
      refreshing.set(userId, pending);
    }
    return pending;
  };

  const withToken = async <T>(userId: number, call: (token: string) => Promise<T>): Promise<T> => {
    try {
      return await call(await accessToken(userId, false));
    } catch (error) {
      if (!(error instanceof GoogleError) || error.status !== 401) throw error;
      try {
        return await call(await accessToken(userId, true));
      } catch (second) {
        if (second instanceof GoogleError && second.status === 401) throw disconnect(userId);
        throw second;
      }
    }
  };

  return {
    connected: (userId) => users.google(userId)?.status === 'ok',

    async context(user) {
      const hit = cache.get(user.id);
      const t = now();
      if (hit && t - hit.at < CACHE_MS) {
        const current = hit.value.current && hit.value.current.end > t ? hit.value.current : null;
        return { ...hit.value, now: t, current };
      }
      return withToken(user.id, async (token) => {
        const listed = await api.list(token, t - 12 * HOUR, t + 12 * HOUR);
        const tz =
          user.prefs.tzOverride ??
          listed.timeZone ??
          users.google(user.id)?.calendarTz ??
          user.prefs.browserTz ??
          'UTC';
        if (listed.timeZone) users.setCalendarTz(user.id, listed.timeZone);
        const busy = await api.freeBusy(token, t, t + 7 * DAY, tz);
        const value: CalendarContext = {
          tz,
          now: t,
          busy: mergeIntervals(busy),
          current: currentEvent(listed.items, t),
          next: nextEvent(listed.items, t),
        };
        cache.set(user.id, { at: t, value });
        return value;
      });
    },

    invalidate: (userId) => void cache.delete(userId),

    async isStillFree(user, start, end, tz) {
      if (start <= now()) return false;
      const busy = await withToken(user.id, (token) =>
        api.freeBusy(token, start - BUFFER, end + BUFFER, tz),
      );
      return !overlapsBusy(start - BUFFER, end + BUFFER, busy);
    },

    async createMeeting(userId, m) {
      const event = await withToken(userId, (token) =>
        api.insert(
          token,
          {
            summary: `Call with ${m.with}`,
            description: 'Booked from Telegram via Aside.',
            start: dateTime(m.start, m.tz),
            end: dateTime(m.end, m.tz),
            conferenceData: {
              createRequest: {
                requestId: m.requestId,
                conferenceSolutionKey: { type: 'hangoutsMeet' },
              },
            },
            reminders: { useDefault: true },
          },
          { conference: true },
        ),
      );
      cache.delete(userId);
      return event;
    },

    async waitForMeetLink(userId, event, timeoutMs) {
      let latest = event;
      const deadline = Date.now() + timeoutMs;
      for (;;) {
        const link = meetLink(latest);
        if (link) return link;
        const failed = latest.conferenceData?.createRequest?.status?.statusCode === 'failure';
        if (failed || Date.now() >= deadline) return null;
        await new Promise((resolve) => setTimeout(resolve, 500));
        try {
          latest = await withToken(userId, (token) => api.get(token, event.id));
        } catch (error) {
          if (!(error instanceof GoogleError)) throw error;
        }
      }
    },

    async createReminder(userId, r) {
      const event = await withToken(userId, (token) =>
        api.insert(
          token,
          {
            summary: `Reply to ${r.counterpart} (promised on Telegram)`,
            start: dateTime(r.dueAt, r.tz),
            end: dateTime(r.dueAt + REMINDER_MINS * MINUTE, r.tz),
            reminders: { useDefault: false, overrides: [{ method: 'popup', minutes: 0 }] },
            transparency: 'transparent',
          },
          { conference: false },
        ),
      );
      cache.delete(userId);
      return event.id;
    },

    async moveReminder(userId, eventId, dueAt, tz) {
      await withToken(userId, (token) =>
        api.patch(token, eventId, {
          start: dateTime(dueAt, tz),
          end: dateTime(dueAt + REMINDER_MINS * MINUTE, tz),
        }),
      );
    },

    async deleteEvent(userId, eventId) {
      await withToken(userId, (token) => api.remove(token, eventId));
      cache.delete(userId);
    },
  };
}
