import { Api } from 'grammy';
import type { Update } from 'grammy/types';
import { describe, expect, it, vi } from 'vitest';
import { createPollingApi, startPolling } from '../src/telegram/polling.ts';
import { ALLOWED_UPDATES } from '../src/telegram/updates.ts';
import { setup } from './helpers.ts';

describe('long polling', () => {
  it('waits longer than Telegram holds the request', () => {
    const api = createPollingApi('1:token');
    expect(api.options?.timeoutSeconds).toBeGreaterThan(25);
  });

  it('processes updates in order, acknowledges them and reports health', async () => {
    const h = setup();
    const requests: Array<{ offset: number; timeout: number; allowed_updates: string[] }> = [];
    const update: Update = { update_id: 41, business_message: h.message('call at 3?') as never };
    const api = new Api('1:token');
    api.config.use(async (_prev, _method, payload, signal) => {
      requests.push(payload as unknown as (typeof requests)[number]);
      if (requests.length === 1) return { ok: true, result: [update] } as never;
      // Later requests wait, as a real long poll does, until the poller stops.
      return new Promise((_resolve, reject) => {
        signal?.addEventListener('abort', () => reject(new Error('aborted')));
      });
    });
    const poller = startPolling(h.app, api);
    await vi.waitFor(() => expect(requests.length).toBe(2));
    expect(poller.healthy).toBe(true);
    expect(requests[0]).toMatchObject({ offset: 0, timeout: 0 });
    expect(requests[1]).toMatchObject({ offset: 42, timeout: 25 });
    expect(requests[0]?.allowed_updates).toEqual([...ALLOWED_UPDATES]);
    await h.app.tasks.idle();
    expect(h.app.cards.open(h.userId)).toHaveLength(1);
    await poller.stop();
  });
});
