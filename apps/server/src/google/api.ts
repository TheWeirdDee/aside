/** Google OAuth 2.0 (PKCE) and the Calendar v3 REST calls Aside uses (PRD 15.2). */
import { z } from 'zod';
import type { Interval } from '../domain.ts';

export const SCOPES = [
  'https://www.googleapis.com/auth/calendar.events',
  'https://www.googleapis.com/auth/calendar.freebusy',
] as const;

const AUTH_URL = 'https://accounts.google.com/o/oauth2/v2/auth';
const TOKEN_URL = 'https://oauth2.googleapis.com/token';
const REVOKE_URL = 'https://oauth2.googleapis.com/revoke';
const CALENDAR = 'https://www.googleapis.com/calendar/v3';

export class GoogleError extends Error {
  readonly status: number;
  readonly reason: string;
  constructor(status: number, reason: string) {
    super(`Google request failed (${status}): ${reason}`);
    this.name = 'GoogleError';
    this.status = status;
    this.reason = reason;
  }
}

const tokenSchema = z.object({
  access_token: z.string(),
  expires_in: z.number(),
  refresh_token: z.string().optional(),
  scope: z.string().optional(),
});

export interface Tokens {
  accessToken: string;
  expiresInSeconds: number;
  refreshToken: string | null;
  scope: string;
}

export interface GoogleOAuth {
  authorizeUrl(input: { state: string; challenge: string }): string;
  exchange(code: string, verifier: string): Promise<Tokens>;
  refresh(refreshToken: string): Promise<Tokens>;
  revoke(token: string): Promise<void>;
}

const eventTime = z.object({ dateTime: z.string().optional(), date: z.string().optional() });

export const eventSchema = z.object({
  id: z.string(),
  status: z.string().optional(),
  summary: z.string().optional(),
  start: eventTime.optional(),
  end: eventTime.optional(),
  transparency: z.string().optional(),
  attendees: z
    .array(z.object({ self: z.boolean().optional(), responseStatus: z.string().optional() }))
    .optional(),
  conferenceData: z
    .object({
      createRequest: z
        .object({ status: z.object({ statusCode: z.string() }).optional() })
        .optional(),
      entryPoints: z.array(z.object({ entryPointType: z.string(), uri: z.string() })).optional(),
    })
    .optional(),
});
export type CalendarEvent = z.infer<typeof eventSchema>;

const freeBusySchema = z.object({
  calendars: z.record(
    z.string(),
    z.object({
      busy: z.array(z.object({ start: z.string(), end: z.string() })).optional(),
      errors: z.array(z.object({ reason: z.string() })).optional(),
    }),
  ),
});

const listSchema = z.object({
  timeZone: z.string().optional(),
  items: z.array(eventSchema).default([]),
});

/** One method per Calendar call; every method takes a valid access token. */
export interface CalendarApi {
  freeBusy(token: string, from: number, to: number, tz: string): Promise<Interval[]>;
  list(
    token: string,
    from: number,
    to: number,
  ): Promise<{ timeZone: string | null; items: CalendarEvent[] }>;
  insert(token: string, body: unknown, options: { conference: boolean }): Promise<CalendarEvent>;
  get(token: string, eventId: string): Promise<CalendarEvent>;
  patch(token: string, eventId: string, body: unknown): Promise<void>;
  remove(token: string, eventId: string): Promise<void>;
}

interface Request {
  url: string;
  init: RequestInit;
  timeoutMs: number;
  /** Safe to repeat once after a network error. */
  retry: boolean;
}

async function send(fetcher: typeof fetch, r: Request): Promise<Response> {
  const attempt = (): Promise<Response> =>
    fetcher(r.url, { ...r.init, signal: AbortSignal.timeout(r.timeoutMs) });
  try {
    return await attempt();
  } catch (error) {
    if (!r.retry || (error instanceof Error && error.name === 'TimeoutError')) {
      throw new GoogleError(0, 'network error');
    }
    await new Promise((resolve) => setTimeout(resolve, 300));
    try {
      return await attempt();
    } catch {
      throw new GoogleError(0, 'network error');
    }
  }
}

async function failure(response: Response): Promise<GoogleError> {
  const body = (await response.json().catch(() => null)) as {
    error?: string | { status?: string; message?: string };
  } | null;
  const error = body?.error;
  const reason =
    typeof error === 'string' ? error : (error?.status ?? error?.message ?? response.statusText);
  return new GoogleError(response.status, reason.slice(0, 200));
}

export function createGoogleOAuth(options: {
  clientId: string;
  clientSecret: string;
  redirectUri: string;
  fetch?: typeof fetch;
}): GoogleOAuth {
  const fetcher = options.fetch ?? fetch;
  const token = async (params: Record<string, string>): Promise<Tokens> => {
    const response = await send(fetcher, {
      url: TOKEN_URL,
      init: {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({
          client_id: options.clientId,
          client_secret: options.clientSecret,
          ...params,
        }).toString(),
      },
      timeoutMs: 8_000,
      retry: false,
    });
    if (!response.ok) throw await failure(response);
    const parsed = tokenSchema.parse(await response.json());
    return {
      accessToken: parsed.access_token,
      expiresInSeconds: parsed.expires_in,
      refreshToken: parsed.refresh_token ?? null,
      scope: parsed.scope ?? '',
    };
  };
  return {
    authorizeUrl({ state, challenge }) {
      const url = new URL(AUTH_URL);
      url.search = new URLSearchParams({
        client_id: options.clientId,
        redirect_uri: options.redirectUri,
        response_type: 'code',
        scope: SCOPES.join(' '),
        access_type: 'offline',
        prompt: 'consent',
        include_granted_scopes: 'true',
        state,
        code_challenge: challenge,
        code_challenge_method: 'S256',
      }).toString();
      return url.toString();
    },
    exchange: (code, verifier) =>
      token({
        grant_type: 'authorization_code',
        code,
        code_verifier: verifier,
        redirect_uri: options.redirectUri,
      }),
    refresh: (refreshToken) => token({ grant_type: 'refresh_token', refresh_token: refreshToken }),
    async revoke(value) {
      const response = await send(fetcher, {
        url: REVOKE_URL,
        init: {
          method: 'POST',
          headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
          body: new URLSearchParams({ token: value }).toString(),
        },
        timeoutMs: 5_000,
        retry: true,
      });
      if (!response.ok) throw await failure(response);
    },
  };
}

export function createCalendarApi(fetcher: typeof fetch = fetch): CalendarApi {
  const request = async (
    token: string,
    path: string,
    options: { method?: string; body?: unknown; timeoutMs: number; retry: boolean },
  ): Promise<Response> => {
    const response = await send(fetcher, {
      url: `${CALENDAR}${path}`,
      init: {
        method: options.method ?? 'GET',
        headers: {
          Authorization: `Bearer ${token}`,
          ...(options.body === undefined ? {} : { 'Content-Type': 'application/json' }),
        },
        ...(options.body === undefined ? {} : { body: JSON.stringify(options.body) }),
      },
      timeoutMs: options.timeoutMs,
      retry: options.retry,
    });
    if (!response.ok) throw await failure(response);
    return response;
  };
  const events = '/calendars/primary/events';
  const one = (id: string): string => `${events}/${encodeURIComponent(id)}`;

  return {
    async freeBusy(token, from, to, tz) {
      const response = await request(token, '/freeBusy', {
        method: 'POST',
        body: {
          timeMin: new Date(from).toISOString(),
          timeMax: new Date(to).toISOString(),
          timeZone: tz,
          items: [{ id: 'primary' }],
        },
        timeoutMs: 4_000,
        retry: true,
      });
      const primary = freeBusySchema.parse(await response.json()).calendars.primary;
      // An unreadable calendar must never look like a free one.
      if (!primary || primary.errors?.length) {
        throw new GoogleError(502, primary?.errors?.[0]?.reason ?? 'calendar missing');
      }
      return (primary.busy ?? []).map((b) => ({
        start: Date.parse(b.start),
        end: Date.parse(b.end),
      }));
    },
    async list(token, from, to) {
      const query = new URLSearchParams({
        timeMin: new Date(from).toISOString(),
        timeMax: new Date(to).toISOString(),
        singleEvents: 'true',
        orderBy: 'startTime',
        maxResults: '20',
      });
      const response = await request(token, `${events}?${query.toString()}`, {
        timeoutMs: 4_000,
        retry: true,
      });
      const parsed = listSchema.parse(await response.json());
      return { timeZone: parsed.timeZone ?? null, items: parsed.items };
    },
    async insert(token, body, { conference }) {
      const query = new URLSearchParams({ sendUpdates: 'none' });
      if (conference) query.set('conferenceDataVersion', '1');
      // Not retried: a repeat could create a second event.
      const response = await request(token, `${events}?${query.toString()}`, {
        method: 'POST',
        body,
        timeoutMs: 8_000,
        retry: false,
      });
      return eventSchema.parse(await response.json());
    },
    async get(token, id) {
      const response = await request(token, one(id), { timeoutMs: 3_000, retry: true });
      return eventSchema.parse(await response.json());
    },
    async patch(token, id, body) {
      await request(token, `${one(id)}?sendUpdates=none`, {
        method: 'PATCH',
        body,
        timeoutMs: 6_000,
        retry: true,
      });
    },
    async remove(token, id) {
      try {
        await request(token, `${one(id)}?sendUpdates=none`, {
          method: 'DELETE',
          timeoutMs: 6_000,
          retry: true,
        });
      } catch (error) {
        // Already gone is the outcome we wanted.
        if (error instanceof GoogleError && (error.status === 404 || error.status === 410)) return;
        throw error;
      }
    },
  };
}
