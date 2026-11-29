import { OsEventTypeList } from '@evenrealities/even_hub_sdk';
import { measureTextWrap } from '@evenrealities/pretext';
import { SCREEN, utf8Length, VOICE } from '@aside/shared';
import { describe, expect, it } from 'vitest';
import { createRecording } from '../src/audio.ts';
import { toInput } from '../src/input.ts';
import { age, buildPage, levelBar, MENU, type Page } from '../src/pages.ts';
import { applyEvent, applySnapshot, initialState, type State } from '../src/state.ts';
import { card, NOW, promise, snapshot, status } from './fixtures.ts';

const ready = (over: Parameters<typeof snapshot>[0] = {}): State => ({
  ...applySnapshot(initialState, snapshot(over)),
  phase: 'ready',
});

/** The firmware limits every page must respect (PRD 9.1). */
function expectValid(page: Page): void {
  const blocks = [...page.texts, ...(page.list ? [page.list] : [])];
  const capturing = page.texts.filter((t) => t.capture).length + (page.list ? 1 : 0);
  expect(capturing, `${page.key}: one event capture`).toBe(1);
  expect(new Set(blocks.map((b) => b.id)).size).toBe(blocks.length);
  expect(blocks.length).toBeLessThanOrEqual(8);
  for (const block of blocks) {
    expect(block.name.length).toBeLessThanOrEqual(16);
    expect(block.y + block.height, `${page.key}.${block.name}`).toBeLessThanOrEqual(SCREEN.height);
  }
  for (let i = 0; i < blocks.length; i += 1) {
    for (let j = i + 1; j < blocks.length; j += 1) {
      const a = blocks[i]!;
      const b = blocks[j]!;
      expect(a.y + a.height <= b.y || b.y + b.height <= a.y, `${page.key} overlap`).toBe(true);
    }
  }
  for (const text of page.texts) {
    const inner = SCREEN.width - 2 * text.padding;
    const needed = measureTextWrap(text.content, inner).height + 2 * text.padding;
    expect(needed, `${page.key}.${text.name} clips: ${text.content}`).toBeLessThanOrEqual(
      text.height,
    );
  }
  if (page.list) {
    expect(page.list.items.length).toBe(page.actions.length);
    expect(page.list.items.length).toBeLessThanOrEqual(4);
    for (const item of page.list.items) expect(utf8Length(item)).toBeLessThanOrEqual(63);
  }
  expect(page.menu.length).toBeLessThanOrEqual(10);
  expect(new Set(page.menu.map((m) => m.id)).size).toBe(page.menu.length);
  for (const entry of page.menu) {
    expect(entry.id).toBeGreaterThan(0);
    expect(entry.name.length).toBeLessThanOrEqual(16);
  }
}

describe('pages (UX-CARD, PRD 9)', () => {
  const overlayStates: State[] = [
    {
      ...ready(),
      overlay: {
        type: 'sent',
        until: 0,
        result: {
          ok: true,
          kind: 'yes',
          title: 'SENT to Ada',
          lines: ['Reply delivered'],
        },
      },
    },
    {
      ...ready(),
      overlay: { type: 'listening', cardId: 'crd_1', startedAt: NOW, level: 9, countdown: false },
    },
    { ...ready(), overlay: { type: 'transcribing', cardId: 'crd_1' } },
    {
      ...ready(),
      overlay: {
        type: 'voice',
        result: {
          cardId: 'crd_1',
          transcript: 'x'.repeat(60),
          draft: 'Can we do 4pm instead? '.repeat(7),
          conflict: false,
          chips: [
            { id: 'r1v1', kind: 'custom', label: 'Send this reply' },
            { id: 'again', kind: 'retry', label: 'Record again' },
            { id: 'cancel', kind: 'dismiss', label: 'Cancel' },
          ],
        },
      },
    },
    { ...ready({ promisesDue: [promise()] }), overlay: { type: 'digest' } },
    {
      ...ready(),
      overlay: {
        type: 'notice',
        until: 0,
        title: 'NOT SENT',
        lines: ['Telegram rejected the message. Nothing was sent.'],
      },
    },
  ];

  it('fits every state inside the 576x288 canvas', () => {
    const states: State[] = [
      initialState,
      {
        ...initialState,
        phase: 'pairing',
        pair: {
          pairingId: 'p',
          code: 'K7Q-4MZ',
          expiresAt: NOW + 600_000,
          setupUrl: 'u',
          botUsername: 'a_very_long_bot_username_for_aside_bot',
        },
      },
      { ...initialState, phase: 'revoked' },
      ready(),
      ready({ queue: [] }),
      ready({ queue: [card({ message: `"${'long message '.repeat(6)}..."` })] }),
      ready({ queue: [], promisesDue: [promise()] }),
      { ...ready(), offlineSince: NOW },
      { ...ready(), offlineSince: NOW - 120_000 },
      ...overlayStates,
    ];
    for (const state of states) {
      expectValid(buildPage(state, NOW, false));
      expectValid(buildPage(state, NOW, true));
    }
  });

  it('lays the card out as one header, two lines, four rows and a status line', () => {
    const page = buildPage(ready(), NOW + 61_000, false);
    expect(page.texts.map((t) => [t.name, t.y, t.height])).toEqual([
      ['hdr', 0, 34],
      ['msg', 34, 60],
      ['status', 254, 34],
    ]);
    expect(page.list).toMatchObject({ y: 94, height: 160 });
    expect(page.texts[0]?.content).toBe('ADA OKAFOR · 1m · asks for a time');
    expect(page.actions[0]).toEqual({ type: 'card', cardId: 'crd_1', chipId: 'r1c1' });
    expect(page.menu.map((m) => m.name)).toEqual([
      'Mark read',
      'Mute chat 1h',
      'Make VIP',
      'Speak a reply',
      'Meeting off',
    ]);
  });

  it('dims low priority, stars VIPs and offers Unsend only inside the window', () => {
    const withUnsend = buildPage(
      ready({ status: status({ unsendUntil: NOW + 1000 }) }),
      NOW,
      false,
    );
    const shown = buildPage(
      { ...ready({ queue: [card({ priority: 'low', vip: true })] }), currentId: 'crd_1' },
      NOW,
      false,
    );
    expect(shown.texts[0]).toMatchObject({ color: 2 });
    expect(shown.texts[0]?.content.startsWith('★ ')).toBe(true);
    expect(withUnsend.menu.some((m) => m.id === MENU.unsend)).toBe(true);
    expect(buildPage(ready(), NOW, false).menu.some((m) => m.id === MENU.unsend)).toBe(false);
  });

  it('formats ages and the level bar', () => {
    expect([age(NOW, NOW), age(NOW, NOW + 300_000), age(NOW, NOW + 7_300_000)]).toEqual([
      'now',
      '5m',
      '2h',
    ]);
    expect(levelBar(0)).toBe('─'.repeat(16));
    expect(levelBar(99)).toBe('━'.repeat(16));
  });
});

describe('idle screen', () => {
  it('shows what is next under the queue state', () => {
    const state = ready({ queue: [], status: status({ next: 'Next 4pm · Design review' }) });
    expect(buildPage(state, NOW, false).texts[1]?.content).toBe(
      'No one waiting.\n\nNext 4pm · Design review',
    );
    expectValid(buildPage(state, NOW, false));
  });
});

describe('state (FR-CARD-04, FR-MEET-03)', () => {
  it('does not swap the shown card when a more urgent one arrives', () => {
    const next = applyEvent(ready(), {
      seq: 11,
      type: 'card.upsert',
      data: card({ id: 'crd_2', priority: 'high' }),
    });
    expect(next.currentId).toBe('crd_1');
    expect(next.queue[0]?.id).toBe('crd_2');
    const removed = applyEvent(next, { seq: 12, type: 'card.remove', data: { id: 'crd_1' } });
    expect(removed.currentId).toBe('crd_2');
    expect(removed.cursor).toBe(12);
  });

  it('does not surface low-priority cards by themselves', () => {
    const state = ready({ queue: [card({ priority: 'low' })] });
    expect(state.currentId).toBeNull();
    expect(buildPage(state, NOW, false).texts[1]?.content).toBe('1 waiting · tap to open');
  });

  it('opens the digest when a meeting ends with work pending', () => {
    const off = status({ meeting: { on: false, until: null, forced: false } });
    const next = applyEvent(ready(), { seq: 11, type: 'status.update', data: off });
    expect(next.overlay).toEqual({ type: 'digest' });
    const idle = applyEvent(ready({ queue: [] }), {
      seq: 11,
      type: 'status.update',
      data: { ...off, waiting: 0 },
    });
    expect(idle.overlay).toBeNull();
  });

  it('shows a due promise over idle but not over an answerable card', () => {
    const due = applyEvent(ready(), { seq: 11, type: 'promise.due', data: promise() });
    expect(buildPage(due, NOW, false).key).toBe('card');
    const removed = applyEvent(due, { seq: 12, type: 'card.remove', data: { id: 'crd_1' } });
    expect(buildPage(removed, NOW, false).key).toBe('promise');
    expect(buildPage({ ...due, promiseFirst: true }, NOW, false).key).toBe('promise');
  });
});

describe('input (PRD 9.6)', () => {
  it('reads omitted zero values', () => {
    expect(toInput({ listEvent: {} as never })).toEqual({ type: 'select', index: 0 });
    expect(toInput({ listEvent: { currentSelectItemIndex: 2 } as never })).toEqual({
      type: 'select',
      index: 2,
    });
    expect(toInput({ sysEvent: {} as never })).toEqual({ type: 'press' });
  });

  it.each([
    [OsEventTypeList.DOUBLE_CLICK_EVENT, 'double'],
    [OsEventTypeList.FOREGROUND_ENTER_EVENT, 'foreground'],
    [OsEventTypeList.FOREGROUND_EXIT_EVENT, 'background'],
    [OsEventTypeList.ABNORMAL_EXIT_EVENT, 'exit'],
    [OsEventTypeList.SYSTEM_EXIT_EVENT, 'exit'],
    [OsEventTypeList.LONG_PRESS_EVENT, 'hold'],
    [OsEventTypeList.LONG_PRESS_RELEASE_EVENT, 'release'],
  ])('maps system event %s to %s', (eventType, type) => {
    expect(toInput({ sysEvent: { eventType } as never })).toEqual({ type });
  });

  it('ignores swipes and motion, and reads menu and audio events', () => {
    expect(toInput({ textEvent: { eventType: 1 } as never })).toBeNull();
    expect(toInput({ sysEvent: { eventType: 8 } as never })).toBeNull();
    expect(toInput({ menuItemClickEvent: { itemID: 4 } as never })).toEqual({
      type: 'menu',
      id: 4,
    });
    expect(toInput({})).toBeNull();
  });
});

describe('recording (FR-VOICE-02)', () => {
  it('caps at fifteen seconds and keeps whole samples', () => {
    const recording = createRecording();
    for (let i = 0; i < 200; i += 1) recording.push(new Uint8Array(3201).fill(40));
    expect(recording.full()).toBe(true);
    expect(recording.level()).toBeGreaterThan(0);
    expect(recording.take().length).toBe(VOICE.maxBytes);
    expect(recording.take().length).toBe(0);
  });

  it('reads silence as zero', () => {
    const recording = createRecording();
    recording.push(new Uint8Array(6400));
    expect(recording.level()).toBe(0);
  });
});
