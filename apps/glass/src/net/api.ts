/** The glasses API client (PRD 12.1). The plugin talks to one origin only. */
import {
  actResultSchema,
  pairStartSchema,
  pairStatusSchema,
  pollResponseSchema,
  stateSnapshotSchema,
  voiceResultSchema,
  type ActResult,
  type PairStart,
  type PairStatus,
  type PushEvent,
  type StateSnapshot,
  type VoiceResult,
} from '@aside/shared';

export class ApiFailure extends Error {
  /** 0 when the server could not be reached. */
  readonly status: number;
  readonly code: string;
  constructor(status: number, code: string, message: string) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

interface Parser<T> {
  parse(value: unknown): T;
}

export interface Api {
  setToken(token: string | null): void;
  pairStart(): Promise<PairStart>;
  pairStatus(pairingId: string): Promise<PairStatus>;
  state(): Promise<StateSnapshot>;
  act(cardId: string, chipId: string, clientActionId: string): Promise<ActResult>;
  actPromise(promiseId: string, chipId: string, clientActionId: string): Promise<ActResult>;
  markRead(cardId: string): Promise<void>;
  mute(chatId: number, minutes: number): Promise<void>;
  setVip(chatId: number, vip: boolean): Promise<void>;
  unsend(): Promise<ActResult>;
  meetingMode(on: boolean, minutes: number): Promise<void>;
  voice(cardId: string, pcm: Uint8Array): Promise<VoiceResult>;
  /** Raw response for the event stream. */
  openStream(cursor: number, signal: AbortSignal): Promise<Response>;
  poll(cursor: number, signal: AbortSignal): Promise<{ events: PushEvent[]; cursor: number }>;
}

/** Longer than the server's slowest action (booking plus Meet wait). */
const ACT_TIMEOUT = 25_000;
const SHORT_TIMEOUT = 8_000;

export function createApi(origin: string, fetcher: typeof fetch = fetch.bind(globalThis)): Api {
  let token: string | null = null;
  const headers = (extra: Record<string, string> = {}): Record<string, string> => ({
    ...(token ? { Authorization: `Bearer ${token}` } : {}),
    ...extra,
  });

  const request = async (path: string, init: RequestInit): Promise<Response> => {
    let response: Response;
    try {
      response = await fetcher(`${origin}${path}`, init);
    } catch {
      throw new ApiFailure(0, 'offline', 'Cannot reach Aside.');
    }
    if (!response.ok) {
      const body = (await response.json().catch(() => null)) as {
        error?: { code?: string; message?: string };
      } | null;
      throw new ApiFailure(
        response.status,
        body?.error?.code ?? 'error',
        body?.error?.message ?? 'Request failed.',
      );
    }
    return response;
  };

  const get = async <T>(path: string, parser: Parser<T>): Promise<T> => {
    const response = await request(path, {
      headers: headers(),
      signal: AbortSignal.timeout(SHORT_TIMEOUT),
    });
    return parser.parse(await response.json());
  };

  const post = async (path: string, body: unknown, timeout = SHORT_TIMEOUT): Promise<unknown> => {
    const response = await request(path, {
      method: 'POST',
      headers: headers({ 'Content-Type': 'application/json' }),
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(timeout),
    });
    return response.json();
  };

  const action = async (path: string, body: unknown): Promise<ActResult> =>
    actResultSchema.parse(await post(path, body, ACT_TIMEOUT));

  const id = encodeURIComponent;

  return {
    setToken(value) {
      token = value;
    },
    pairStart: async () => pairStartSchema.parse(await post('/v1/pair/start', {})),
    pairStatus: (pairingId) => get(`/v1/pair/status?pairingId=${id(pairingId)}`, pairStatusSchema),
    state: () => get('/v1/glass/state', stateSnapshotSchema),
    act: (cardId, chipId, clientActionId) =>
      action(`/v1/glass/cards/${id(cardId)}/act`, { chipId, clientActionId }),
    actPromise: (promiseId, chipId, clientActionId) =>
      action(`/v1/glass/promises/${id(promiseId)}/act`, { chipId, clientActionId }),
    markRead: async (cardId) => void (await post(`/v1/glass/cards/${id(cardId)}/read`, {})),
    mute: async (chatId, minutes) =>
      void (await post(`/v1/glass/chats/${chatId}/mute`, { minutes })),
    setVip: async (chatId, vip) => void (await post(`/v1/glass/chats/${chatId}/vip`, { vip })),
    unsend: () => action('/v1/glass/unsend-last', {}),
    meetingMode: async (on, minutes) =>
      void (await post('/v1/glass/meeting-mode', { on, minutes })),
    async voice(cardId, pcm) {
      const response = await request(`/v1/glass/voice?cardId=${id(cardId)}`, {
        method: 'POST',
        headers: headers({ 'Content-Type': 'application/octet-stream' }),
        body: new Uint8Array(pcm),
        signal: AbortSignal.timeout(ACT_TIMEOUT),
      });
      return voiceResultSchema.parse(await response.json());
    },
    openStream: (cursor, signal) =>
      request(`/v1/glass/stream?cursor=${cursor}`, {
        headers: headers({ Accept: 'text/event-stream' }),
        signal,
      }),
    async poll(cursor, signal) {
      const response = await request(`/v1/glass/poll?cursor=${cursor}`, {
        headers: headers(),
        signal: AbortSignal.any([signal, AbortSignal.timeout(35_000)]),
      });
      return pollResponseSchema.parse(await response.json());
    },
  };
}
