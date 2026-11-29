import { describe, expect, it, vi } from 'vitest';
import { ApiFailure, createApi, type Api } from '../src/net/api.ts';
import { backoffDelay, parseFrames, startStream, toPushEvent } from '../src/net/stream.ts';

describe('SSE parsing (PRD 13.1)', () => {
  it('returns whole frames and keeps the remainder', () => {
    const { frames, rest } = parseFrames(
      'event: ping\ndata: {}\n\nid: 4\r\nevent: card.remove\r\ndata: {"id":"a"}\r\n\r\nid: 5\nev',
    );
    expect(frames).toEqual([
      { event: 'ping', data: '{}', id: null },
      { event: 'card.remove', data: '{"id":"a"}', id: '4' },
    ]);
    expect(rest).toBe('id: 5\nev');
  });

  it('accepts only well-formed events', () => {
    expect(toPushEvent({ event: 'card.remove', data: '{"id":"a"}', id: '4' }, 0)).toEqual({
      seq: 4,
      type: 'card.remove',
      data: { id: 'a' },
    });
    expect(toPushEvent({ event: 'ping', data: '{}', id: null }, 0)).toBeNull();
    expect(toPushEvent({ event: 'card.remove', data: 'nope', id: '4' }, 0)).toBeNull();
    expect(toPushEvent({ event: 'card.remove', data: '{}', id: '4' }, 0)).toBeNull();
  });

  it('backs off to fifteen seconds with jitter', () => {
    expect([0, 1, 2, 9].map((n) => backoffDelay(n, 0.5))).toEqual([500, 1000, 2000, 15_000]);
    expect(backoffDelay(0, 0)).toBe(400);
    expect(backoffDelay(0, 1)).toBe(600);
  });
});

describe('transport', () => {
  const handlers = () => {
    let cursor = 0;
    const events: string[] = [];
    return {
      events,
      handlers: {
        cursor: () => cursor,
        event: (e: { seq: number; type: string }) => {
          cursor = e.seq;
          events.push(e.type);
        },
        online: vi.fn(),
        offline: vi.fn(),
        unauthorized: vi.fn(),
      },
    };
  };
  const base = createApi('http://x');

  it('reads pushes from the stream and resumes from the cursor', async () => {
    const cursors: number[] = [];
    const api: Api = {
      ...base,
      async openStream(cursor) {
        cursors.push(cursor);
        return new Response('id: 7\nevent: card.remove\ndata: {"id":"a"}\n\n');
      },
    };
    const h = handlers();
    const stream = startStream(api, h.handlers);
    await vi.waitFor(() => expect(cursors.length).toBeGreaterThanOrEqual(2), { timeout: 3000 });
    stream.stop();
    expect(h.events[0]).toBe('card.remove');
    expect(cursors.slice(0, 2)).toEqual([0, 7]);
  });

  it('falls back to long polling when a reachable server cannot stream', async () => {
    const api: Api = {
      ...base,
      openStream: () => Promise.reject(new ApiFailure(502, 'bad', 'no stream')),
      poll: async (cursor, signal) => {
        if (cursor > 0) {
          await new Promise((resolve) => signal.addEventListener('abort', resolve));
        }
        return { events: [{ seq: 3, type: 'card.remove', data: { id: 'b' } }], cursor: 3 };
      },
    };
    const h = handlers();
    const stream = startStream(api, h.handlers);
    await vi.waitFor(() => expect(h.events).toContain('card.remove'), { timeout: 4000 });
    expect(stream.mode()).toBe('poll');
    stream.stop();
  });

  it('stays on streaming through a network outage and stops on 401', async () => {
    let calls = 0;
    const api: Api = {
      ...base,
      openStream: () => {
        calls += 1;
        return Promise.reject(
          calls < 3 ? new ApiFailure(0, 'offline', 'x') : new ApiFailure(401, 'unauthorized', 'x'),
        );
      },
    };
    const h = handlers();
    const stream = startStream(api, h.handlers);
    await vi.waitFor(() => expect(h.handlers.unauthorized).toHaveBeenCalled(), { timeout: 5000 });
    expect(stream.mode()).toBe('stream');
    expect(h.handlers.offline).toHaveBeenCalledTimes(2);
  });

  it('reports an unreachable server with status 0', async () => {
    const api = createApi('http://x', () => Promise.reject(new TypeError('failed')));
    await expect(api.state()).rejects.toMatchObject({ status: 0, code: 'offline' });
  });
});
