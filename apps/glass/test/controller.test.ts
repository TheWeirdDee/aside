import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { callQueue, type Glasses } from '../src/bridge.ts';
import {
  createController,
  NOTICE_MS,
  TAP_GUARD_MS,
  TOKEN_KEY,
  type Controller,
} from '../src/controller.ts';
import { ApiFailure, type Api } from '../src/net/api.ts';
import type { StreamHandlers } from '../src/net/stream.ts';
import { MENU, type Page } from '../src/pages.ts';
import { createRenderer, RECOVER_AFTER } from '../src/renderer.ts';
import { card, NOW, sentResult, snapshot, status } from './fixtures.ts';

function fakeGlasses() {
  const log: string[] = [];
  const pages: Page[] = [];
  const storage = new Map<string, string>();
  const glasses: Glasses = {
    async create(page) {
      log.push('create');
      pages.push(page);
      return true;
    },
    async rebuild(page) {
      log.push('rebuild');
      pages.push(page);
      return true;
    },
    async updateText(block) {
      log.push(`text:${block.name}:${block.content}`);
      return true;
    },
    async microphone(on) {
      log.push(`mic:${on}`);
      return true;
    },
    async exitDialog() {
      log.push('exit');
      return true;
    },
    read: async (key) => storage.get(key) ?? '',
    async write(key, value) {
      storage.set(key, value);
      return true;
    },
    listen: () => () => {},
  };
  return { glasses, log, pages, storage };
}

function fakeApi(over: Partial<Api> = {}) {
  const api: Api = {
    setToken: vi.fn(),
    pairStart: vi.fn(async () => ({
      pairingId: 'p1',
      code: 'K7Q-4MZ',
      expiresAt: Date.now() + 600_000,
      setupUrl: 'u',
      botUsername: 'aside_bot',
    })),
    pairStatus: vi.fn(async () => ({ state: 'claimed' as const, deviceToken: 'tok' })),
    state: vi.fn(async () => snapshot()),
    act: vi.fn(async () => sentResult),
    actPromise: vi.fn(async () => sentResult),
    markRead: vi.fn(async () => {}),
    mute: vi.fn(async () => {}),
    setVip: vi.fn(async () => {}),
    unsend: vi.fn(async () => sentResult),
    meetingMode: vi.fn(async () => {}),
    voice: vi.fn(async () => ({
      cardId: 'crd_1',
      transcript: 'four instead',
      draft: 'Four instead.',
      conflict: false,
      chips: [
        { id: 'r1v1', kind: 'custom' as const, label: 'Send this reply' },
        { id: 'again', kind: 'retry' as const, label: 'Record again' },
        { id: 'cancel', kind: 'dismiss' as const, label: 'Cancel' },
      ],
    })),
    openStream: vi.fn(),
    poll: vi.fn(),
    ...over,
  };
  return api;
}

describe('controller', () => {
  let controller: Controller;
  let handlers: StreamHandlers;
  let ids = 0;

  beforeEach(() => {
    vi.useFakeTimers({ now: NOW });
    ids = 0;
  });
  afterEach(() => {
    controller.stop();
    vi.useRealTimers();
  });

  async function boot(api = fakeApi(), token = 'tok') {
    const g = fakeGlasses();
    if (token) g.storage.set(TOKEN_KEY, token);
    controller = createController({
      glasses: g.glasses,
      api,
      replay: false,
      newId: () => `id-${(ids += 1)}`,
      log: () => {},
      stream: (_api, h) => {
        handlers = h;
        return { stop() {}, mode: () => 'stream' };
      },
    });
    await controller.start();
    await vi.advanceTimersByTimeAsync(TAP_GUARD_MS + 50);
    return { ...g, api };
  }
  const settle = () => vi.advanceTimersByTimeAsync(TAP_GUARD_MS + 50);

  it('pairs, stores the token and shows the queue', async () => {
    const g = await boot(fakeApi(), '');
    expect(g.pages.at(-1)?.key).toBe('pair');
    await vi.advanceTimersByTimeAsync(2_100);
    expect(g.storage.get(TOKEN_KEY)).toBe('tok');
    expect(g.pages.at(-1)?.key).toBe('card');
    // The startup page is created exactly once (PRD 9.2).
    expect(g.log.filter((l) => l === 'create')).toHaveLength(1);
  });

  it('sends the highlighted reply once, however fast the taps come', async () => {
    let release: () => void = () => {};
    const act = vi.fn(
      () => new Promise<typeof sentResult>((resolve) => (release = () => resolve(sentResult))),
    );
    const g = await boot(fakeApi({ act }));
    controller.input({ type: 'select', index: 0 });
    controller.input({ type: 'select', index: 0 });
    controller.input({ type: 'select', index: 1 });
    await settle();
    expect(act).toHaveBeenCalledTimes(1);
    expect(act).toHaveBeenCalledWith('crd_1', 'r1c1', 'id-1');
    expect(g.log).toContain('text:status:SENDING...');
    release();
    await settle();
    expect(g.pages.at(-1)?.key).toBe('sent');
  });

  it('ignores a tap that lands as the screen changes', async () => {
    const g = await boot();
    handlers.event({
      seq: 11,
      type: 'card.upsert',
      data: card({ chips: [{ id: 'r2c1', kind: 'ack', label: 'Got it' }] }),
    });
    await vi.advanceTimersByTimeAsync(10);
    controller.input({ type: 'select', index: 0 });
    await settle();
    expect(g.api.act).not.toHaveBeenCalled();
    controller.input({ type: 'select', index: 0 });
    expect(g.api.act).toHaveBeenCalledWith('crd_1', 'r2c1', 'id-1');
  });

  it('never claims a reply was not sent when the answer is lost', async () => {
    const g = await boot(
      fakeApi({ act: vi.fn(async () => Promise.reject(new ApiFailure(0, 'offline', 'x'))) }),
    );
    controller.input({ type: 'select', index: 0 });
    await vi.advanceTimersByTimeAsync(50);
    const page = g.pages.at(-1)!;
    expect(controller.state().overlay).toMatchObject({ type: 'notice', title: 'NO ANSWER' });
    expect(JSON.stringify(g.log.concat(page.texts.map((t) => t.content)))).toContain(
      'Check Telegram',
    );
    await vi.advanceTimersByTimeAsync(NOTICE_MS + 300);
    expect(controller.state().overlay).toBeNull();
  });

  it('records while held and sends only after confirmation', async () => {
    const g = await boot();
    controller.input({ type: 'hold' });
    await vi.advanceTimersByTimeAsync(10);
    expect(g.log).toContain('mic:true');
    for (let i = 0; i < 8; i += 1) controller.input({ type: 'audio', pcm: new Uint8Array(3200) });
    controller.input({ type: 'release' });
    await settle();
    expect(g.log).toContain('mic:false');
    expect(g.api.voice).toHaveBeenCalledTimes(1);
    expect(g.api.act).not.toHaveBeenCalled();
    expect(g.pages.at(-1)?.key).toBe('voice');
    controller.input({ type: 'select', index: 0 });
    expect(g.api.act).toHaveBeenCalledWith('crd_1', 'r1v1', 'id-1');
  });

  it('discards a recording that is too short', async () => {
    const g = await boot();
    controller.input({ type: 'hold' });
    controller.input({ type: 'audio', pcm: new Uint8Array(3200) });
    controller.input({ type: 'release' });
    await settle();
    expect(g.api.voice).not.toHaveBeenCalled();
    expect(controller.state().overlay).toMatchObject({ title: 'TOO SHORT' });
  });

  it('uses a six second countdown from the menu', async () => {
    const g = await boot();
    controller.input({ type: 'menu', id: MENU.speak });
    await vi.advanceTimersByTimeAsync(10);
    for (let i = 0; i < 8; i += 1) controller.input({ type: 'audio', pcm: new Uint8Array(3200) });
    await vi.advanceTimersByTimeAsync(6_300);
    expect(g.api.voice).toHaveBeenCalledTimes(1);
  });

  it('runs the menu actions on the shown card', async () => {
    const g = await boot();
    controller.input({ type: 'menu', id: MENU.mute });
    await settle();
    expect(g.api.mute).toHaveBeenCalledWith(900, 60);
    await vi.advanceTimersByTimeAsync(NOTICE_MS);
    controller.input({ type: 'menu', id: MENU.meeting });
    expect(g.api.meetingMode).toHaveBeenCalledWith(false, 60);
  });

  it('shows the exit dialog on a double press', async () => {
    const g = await boot();
    controller.input({ type: 'double' });
    await vi.advanceTimersByTimeAsync(10);
    expect(g.log).toContain('exit');
  });

  it('clears the token and offers pairing when the device is removed', async () => {
    const g = await boot();
    handlers.unauthorized();
    await settle();
    expect(g.pages.at(-1)?.texts[0]?.content).toContain('removed');
    expect(g.storage.get(TOKEN_KEY)).toBe('');
    controller.input({ type: 'press' });
    await settle();
    expect(g.api.pairStart).toHaveBeenCalled();
  });

  it('says it is offline and recovers', async () => {
    const g = await boot();
    handlers.offline();
    await settle();
    expect(g.log).toContain('text:status:OFFLINE - retrying...');
    handlers.online();
    await settle();
    expect(g.log.at(-1)).toContain('BUSY TILL');
  });

  it('refreshes on return to the foreground', async () => {
    const g = await boot(
      fakeApi({
        state: vi
          .fn()
          .mockResolvedValueOnce(snapshot())
          .mockResolvedValue(snapshot({ queue: [], status: status({ waiting: 0 }) })),
      }),
    );
    controller.input({ type: 'foreground' });
    await settle();
    expect(g.pages.at(-1)?.key).toBe('idle');
  });
});

describe('renderer', () => {
  const page = (content: string, items = ['a']): Page => ({
    key: 'card',
    texts: [
      { id: 1, name: 'hdr', y: 0, height: 34, padding: 3, content, color: 4, capture: false },
    ],
    list: { id: 5, name: 'opts', y: 94, height: 40, items },
    actions: [{ type: 'none' }],
    menu: [],
  });

  it('updates text in place and rebuilds only when rows change', async () => {
    const g = fakeGlasses();
    const renderer = createRenderer(g.glasses, { now: Date.now, onError: () => {} });
    await renderer.render(page('one'));
    await renderer.render(page('two'));
    await renderer.render(page('two', ['b']));
    expect(g.log).toEqual(['create', 'text:hdr:two', 'rebuild']);
  });

  it('opens the page again after the glasses closed it', async () => {
    const g = fakeGlasses();
    let closed = false;
    const glasses: Glasses = {
      ...g.glasses,
      create: async (p) => {
        closed = false;
        return g.glasses.create(p);
      },
      rebuild: async (p) => (closed ? false : g.glasses.rebuild(p)),
      updateText: async (b) => (closed ? false : g.glasses.updateText(b)),
    };
    let time = 0;
    const renderer = createRenderer(glasses, { now: () => time, onError: () => {} });
    await renderer.render(page('one'));
    closed = true;
    await renderer.render(page('two'));
    expect(renderer.shown()).toBeNull();
    // Too soon: a dialog may still be on screen.
    await renderer.render(page('three'));
    expect(g.log).toEqual(['create']);
    time = RECOVER_AFTER;
    await renderer.render(page('four'));
    expect(g.log).toEqual(['create', 'create']);
    expect(renderer.shown()?.page.texts[0]?.content).toBe('four');
  });

  it('draws only the newest of several queued pages', async () => {
    const g = fakeGlasses();
    const renderer = createRenderer(g.glasses, { now: Date.now, onError: () => {} });
    const first = renderer.render(page('1'));
    void renderer.render(page('2'));
    void renderer.render(page('3'));
    await first;
    expect(g.log).toEqual(['create', 'text:hdr:3']);
  });
});

describe('bridge queue (PRD 9.1)', () => {
  it('runs calls one at a time and times out a hung call', async () => {
    vi.useFakeTimers();
    try {
      const queue = callQueue(100);
      const order: string[] = [];
      const hung = queue(() => new Promise<void>(() => order.push('first')));
      const next = queue(async () => void order.push('second'));
      const failed = expect(hung).rejects.toThrow('timed out');
      await vi.advanceTimersByTimeAsync(99);
      expect(order).toEqual(['first']);
      await vi.advanceTimersByTimeAsync(2);
      await failed;
      await next;
      expect(order).toEqual(['first', 'second']);
    } finally {
      vi.useRealTimers();
    }
  });
});
