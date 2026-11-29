/**
 * Receiving pushes (PRD 13.1): server-sent events read through fetch (so the
 * token goes in a header), falling back to long polling when streaming fails.
 */
import { pushEventSchema, type PushEvent } from '@aside/shared';
import { ApiFailure, type Api } from './api.ts';

export interface Frame {
  event: string;
  data: string;
  id: string | null;
}

/** Splits complete SSE frames from a buffer; returns the unfinished rest. */
export function parseFrames(buffer: string): { frames: Frame[]; rest: string } {
  const blocks = buffer.replace(/\r\n/g, '\n').split('\n\n');
  const rest = blocks.pop() ?? '';
  const frames: Frame[] = [];
  for (const block of blocks) {
    let event = 'message';
    let id: string | null = null;
    const data: string[] = [];
    for (const line of block.split('\n')) {
      const colon = line.indexOf(':');
      if (colon <= 0) continue;
      const field = line.slice(0, colon);
      const value = line.slice(colon + 1).replace(/^ /, '');
      if (field === 'event') event = value;
      else if (field === 'data') data.push(value);
      else if (field === 'id') id = value;
    }
    frames.push({ event, data: data.join('\n'), id });
  }
  return { frames, rest };
}

export function toPushEvent(frame: Frame, fallbackSeq: number): PushEvent | null {
  let data: unknown;
  try {
    data = JSON.parse(frame.data || '{}');
  } catch {
    return null;
  }
  const seq = frame.id === null ? fallbackSeq : Number(frame.id);
  const parsed = pushEventSchema.safeParse({ seq, type: frame.event, data });
  return parsed.success ? parsed.data : null;
}

const BACKOFF = [500, 1_000, 2_000, 4_000, 8_000, 15_000];

export function backoffDelay(attempt: number, random = Math.random()): number {
  const base = BACKOFF[Math.min(attempt, BACKOFF.length - 1)] ?? 15_000;
  return Math.round(base * (0.8 + random * 0.4));
}

export interface StreamHandlers {
  cursor(): number;
  event(event: PushEvent): void;
  online(): void;
  offline(): void;
  unauthorized(): void;
}

export interface StreamOptions {
  /** The server pings at once; silence means the WebView is buffering. */
  firstByteMs: number;
  idleMs: number;
}

export interface Stream {
  stop(): void;
  mode(): 'stream' | 'poll';
}

export function startStream(
  api: Api,
  handlers: StreamHandlers,
  options: StreamOptions = { firstByteMs: 8_000, idleMs: 35_000 },
): Stream {
  const stop = new AbortController();
  let mode: 'stream' | 'poll' = 'stream';
  let failures: number[] = [];
  let attempt = 0;

  const alive = (): void => {
    attempt = 0;
    handlers.online();
  };

  const readStream = async (): Promise<void> => {
    const connection = new AbortController();
    const signal = AbortSignal.any([stop.signal, connection.signal]);
    let watchdog = setTimeout(() => connection.abort(), options.firstByteMs);
    try {
      const response = await api.openStream(handlers.cursor(), signal);
      const reader = response.body?.getReader();
      if (!reader) throw new Error('streaming unsupported');
      const decoder = new TextDecoder();
      let buffer = '';
      for (;;) {
        const { done, value } = await reader.read();
        if (done) throw new Error('stream closed');
        clearTimeout(watchdog);
        watchdog = setTimeout(() => connection.abort(), options.idleMs);
        alive();
        const { frames, rest } = parseFrames(buffer + decoder.decode(value, { stream: true }));
        buffer = rest;
        for (const frame of frames) {
          const event = toPushEvent(frame, handlers.cursor());
          if (event) handlers.event(event);
        }
      }
    } finally {
      clearTimeout(watchdog);
      connection.abort();
    }
  };

  const pollOnce = async (): Promise<void> => {
    const result = await api.poll(handlers.cursor(), stop.signal);
    alive();
    for (const event of result.events) handlers.event(event);
  };

  const pause = (ms: number): Promise<void> =>
    new Promise((resolve) => {
      const done = (): void => {
        clearTimeout(timer);
        stop.signal.removeEventListener('abort', done);
        resolve();
      };
      const timer = setTimeout(done, ms);
      stop.signal.addEventListener('abort', done);
    });

  void (async () => {
    while (!stop.signal.aborted) {
      try {
        if (mode === 'stream') await readStream();
        else await pollOnce();
      } catch (error) {
        if (stop.signal.aborted) break;
        if (error instanceof ApiFailure && error.status === 401) {
          handlers.unauthorized();
          break;
        }
        handlers.offline();
        if (mode === 'stream') {
          const now = Date.now();
          failures = [...failures.filter((t) => now - t < 60_000), now];
          // A network outage should not demote streaming; a reachable server that
          // cannot stream should.
          const reachable = !(error instanceof ApiFailure && error.status === 0);
          if (failures.length >= 2 && reachable) mode = 'poll';
        }
        await pause(backoffDelay(attempt));
        attempt += 1;
      }
    }
  })();

  return { stop: () => stop.abort(), mode: () => mode };
}
