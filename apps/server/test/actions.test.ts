import { describe, expect, it } from 'vitest';
import type { ActResult, StateSnapshot } from '@aside/shared';
import { MINUTE } from '../src/domain.ts';
import { GoogleError } from '../src/google/api.ts';
import { recover, tickLater, tickMeetings, tickPromises, tickStale } from '../src/scheduler.ts';
import { TelegramError } from '../src/telegram/port.ts';
import { ADA, at, CONNECTION, json, MEET, setup, type Harness } from './helpers.ts';

async function tap(
  h: Harness,
  token: string,
  cardId: string,
  chipId: string,
  clientActionId = h.actionId(),
): Promise<ActResult> {
  const response = await h.post(`/v1/glass/cards/${cardId}/act`, token, { chipId, clientActionId });
  expect(response.status).toBe(200);
  const result = (await response.json()) as ActResult;
  await h.app.tasks.idle();
  return result;
}

async function hero(h: Harness = setup()) {
  const card = await h.receive('can we jump on a call at 3?');
  return { h, card, token: h.pairDevice() };
}

describe('accept and book (FR-ACT-02, FR-CAL-04, PRD 7.2)', () => {
  it('creates the event with Meet, sends the link as the owner and marks read', async () => {
    const { h, card, token } = await hero();
    const result = await tap(h, token, card.id, 'r1c1');
    expect(result).toEqual({
      ok: true,
      kind: 'accept_book',
      title: 'SENT to Ada',
      lines: ['Event 3pm-3:30pm created', 'Meet link sent'],
    });
    expect(h.calendar.inserted[0]).toMatchObject({
      summary: 'Call with Ada Okafor',
      description: 'Booked from Telegram via Aside.',
      start: { dateTime: new Date(at(15)).toISOString(), timeZone: 'Africa/Lagos' },
      conferenceData: { createRequest: { conferenceSolutionKey: { type: 'hangoutsMeet' } } },
    });
    expect(h.telegram.sent).toEqual([
      {
        connectionId: CONNECTION,
        chatId: ADA,
        text: `Yes, 3pm works (WAT). Here's the link: ${MEET}`,
        replyTo: card.messageId,
      },
    ]);
    expect(h.telegram.read).toEqual([[CONNECTION, ADA, card.messageId]]);
    expect(h.app.cards.get(h.userId, card.id)?.state).toBe('sent');
  });

  it('does not send or book when the slot was just taken (FR-ACT-03)', async () => {
    const { h, card, token } = await hero();
    h.calendar.addEvent('Surprise', at(15), at(15, 30));
    const result = await tap(h, token, card.id, 'r1c1');
    expect(result).toMatchObject({
      ok: false,
      code: 'conflict',
      title: 'That slot just got booked',
    });
    expect(h.telegram.sent).toHaveLength(0);
    expect(h.calendar.inserted).toHaveLength(0);
    const replanned = h.app.cards.get(h.userId, card.id)!;
    expect(replanned).toMatchObject({ state: 'ready', revision: 2 });
    expect(replanned.chips.map((c) => c.kind)).not.toContain('accept_book');
  });

  it('rejects the stale chip id after a re-plan', async () => {
    const { h, card, token } = await hero();
    h.calendar.addEvent('Surprise', at(15), at(15, 30));
    await tap(h, token, card.id, 'r1c1');
    const result = await tap(h, token, card.id, 'r1c1');
    expect(result).toMatchObject({ ok: false, code: 'conflict' });
    expect(h.telegram.sent).toHaveLength(0);
  });

  it('removes the event when Telegram definitely did not deliver (FR-ACT-04)', async () => {
    const { h, card, token } = await hero();
    h.telegram.failNext(new TelegramError('rejected', 'nope'));
    const result = await tap(h, token, card.id, 'r1c1');
    expect(result).toMatchObject({ ok: false, code: 'upstream_error', title: 'NOT SENT' });
    expect(h.calendar.removed).toHaveLength(1);
    expect(h.app.cards.get(h.userId, card.id)).toMatchObject({
      state: 'failed',
      failure: { retryChipId: 'r1c1' },
    });
    const retried = await tap(h, token, card.id, 'retry');
    expect(retried.ok).toBe(true);
    expect(h.telegram.sent).toHaveLength(1);
    expect(h.calendar.inserted).toHaveLength(2);
  });

  it('keeps the event and offers no retry when delivery is unknown', async () => {
    const { h, card, token } = await hero();
    h.telegram.failNext(new TelegramError('unknown_outcome', 'timeout'));
    const result = await tap(h, token, card.id, 'r1c1');
    expect(result).toMatchObject({ ok: false, code: 'unknown_outcome', title: 'CHECK TELEGRAM' });
    expect(h.calendar.removed).toHaveLength(0);
    expect(h.app.cards.get(h.userId, card.id)?.failure?.retryChipId).toBeNull();
    const retry = await tap(h, token, card.id, 'retry');
    expect(retry.ok).toBe(false);
    expect(h.telegram.sent).toHaveLength(0);
  });

  it('sends nothing when the calendar will not create the event', async () => {
    const { h, card, token } = await hero();
    h.calendar.state.failInsert = new GoogleError(500, 'backendError');
    const result = await tap(h, token, card.id, 'r1c1');
    expect(result).toMatchObject({ ok: false, code: 'upstream_error' });
    expect(h.telegram.sent).toHaveLength(0);
    expect(h.app.cards.get(h.userId, card.id)?.state).toBe('ready');
  });

  it('sends the Meet link in a second message when it is late (FR-CAL-05)', async () => {
    const { h, card, token } = await hero();
    // Not ready within the first four seconds (about eight polls).
    h.calendar.state.meetAfterPolls = 10;
    const result = await tap(h, token, card.id, 'r1c1');
    expect(result.lines).toContain('Meet link to follow');
    expect(h.telegram.sent.map((m) => m.text)).toEqual([
      'Yes, 3pm works (WAT). Meet link to follow.',
      `Meet link: ${MEET}`,
    ]);
  });
});

describe('other replies', () => {
  it('sends a counter offer without booking', async () => {
    const { h, card, token } = await hero();
    const result = await tap(h, token, card.id, 'r1c2');
    expect(result.lines).toEqual(['Offered 3:30pm, 4pm']);
    expect(h.telegram.sent[0]?.text).toBe('I can do 3:30pm or 4pm (WAT). Which works for you?');
    expect(h.calendar.inserted).toHaveLength(0);
  });

  it('re-plans instead of offering a time that filled up', async () => {
    const { h, card, token } = await hero();
    h.calendar.addEvent('Surprise', at(15, 30), at(16));
    const result = await tap(h, token, card.id, 'r1c2');
    expect(result).toMatchObject({ ok: false, title: 'Times have changed' });
    expect(h.telegram.sent).toHaveLength(0);
  });

  it('does not send a promise whose time has passed', async () => {
    const { h, card, token } = await hero();
    h.clock.now = at(14, 32);
    const result = await tap(h, token, card.id, 'r1c3');
    expect(result).toMatchObject({ ok: false, code: 'conflict' });
    expect(h.telegram.sent).toHaveLength(0);
  });

  it('refuses when permission was removed after the card arrived', async () => {
    const { h, card, token } = await hero();
    h.app.db.prepare('UPDATE business_connections SET can_reply = 0').run();
    const result = await tap(h, token, card.id, 'r1c2');
    expect(result).toMatchObject({ ok: false, code: 'cannot_reply' });
    expect(h.app.cards.get(h.userId, card.id)?.state).toBe('readonly');
  });

  it('skips mark-read without that permission (FR-TG-08)', async () => {
    const { h, card, token } = await hero();
    h.app.db.prepare('UPDATE business_connections SET can_read_messages = 0').run();
    await tap(h, token, card.id, 'r1c2');
    expect(h.telegram.read).toHaveLength(0);
  });

  it('retries only a short rate limit', async () => {
    const { h, card, token } = await hero();
    h.telegram.failNext(new TelegramError('rate_limited', 'slow', { retryAfter: 1 }));
    expect((await tap(h, token, card.id, 'r1c2')).ok).toBe(true);
    expect(h.telegram.sent).toHaveLength(1);
  });
});

describe('never twice (FR-ACT-01, P1)', () => {
  it('returns the first result for a repeated client action id', async () => {
    const { h, card, token } = await hero();
    const id = h.actionId();
    const first = await tap(h, token, card.id, 'r1c1', id);
    const second = await tap(h, token, card.id, 'r1c1', id);
    expect(second).toEqual(first);
    expect(h.telegram.sent).toHaveLength(1);
    expect(h.calendar.inserted).toHaveLength(1);
  });

  it('sends once when two different taps race', async () => {
    const { h, card, token } = await hero();
    const results = await Promise.all([
      tap(h, token, card.id, 'r1c1'),
      tap(h, token, card.id, 'r1c2'),
    ]);
    expect(results.filter((r) => r.ok)).toHaveLength(1);
    expect(h.telegram.sent).toHaveLength(1);
  });

  it('marks an interrupted send as unknown after a restart', async () => {
    const { h, card } = await hero();
    h.app.cards.transition(card.id, ['ready'], 'sending', h.clock.now);
    recover(h.app);
    expect(h.app.cards.get(h.userId, card.id)).toMatchObject({
      state: 'failed',
      failure: { code: 'unknown_outcome', retryChipId: null },
    });
    expect(h.telegram.sent).toHaveLength(0);
  });

  it('sends nothing without a tap: arrival and drafting are silent', async () => {
    const { h } = await hero();
    tickPromises(h.app);
    tickLater(h.app);
    await h.app.tasks.idle();
    expect(h.telegram.sent).toHaveLength(0);
    expect(h.calendar.inserted).toHaveLength(0);
  });
});

describe('promises (FR-PROM-01..05, PRD 7.3)', () => {
  async function promised() {
    const { h, card, token } = await hero();
    await tap(h, token, card.id, 'r1c3');
    const promise = h.app.activity.openPromises(h.userId)[0]!;
    return { h, card, token, promise };
  }
  const act = async (h: Harness, token: string, id: string, chipId: string) => {
    const response = await h.post(`/v1/glass/promises/${id}/act`, token, {
      chipId,
      clientActionId: h.actionId(),
    });
    const result = (await response.json()) as ActResult;
    await h.app.tasks.idle();
    return result;
  };

  it('saves a transparent reminder that does not block the calendar', async () => {
    const { h, promise } = await promised();
    expect(promise.dueAt).toBe(at(14, 31));
    expect(h.calendar.inserted[0]).toMatchObject({
      summary: 'Reply to Ada Okafor (promised on Telegram)',
      transparency: 'transparent',
      reminders: { useDefault: false, overrides: [{ method: 'popup', minutes: 0 }] },
    });
  });

  it('keeps one open promise per chat', async () => {
    const { h, token, promise } = await promised();
    const next = await h.receive('did you see the contract?');
    await tap(h, token, next.id, 'r1c1');
    expect(h.app.activity.openPromises(h.userId)).toHaveLength(1);
    expect(h.calendar.inserted).toHaveLength(1);
    expect(h.calendar.patched[0]?.[0]).toBe(promise.eventId);
  });

  it('is announced once when due', async () => {
    const { h } = await promised();
    h.clock.now = at(14, 31);
    tickPromises(h.app);
    tickPromises(h.app);
    const due = h.app.bus.after(h.userId, 0).filter((e) => e.type === 'promise.due');
    expect(due).toHaveLength(1);
    expect(due[0]?.data).toMatchObject({ header: 'PROMISE · ADA OKAFOR · due now' });
  });

  it('snoozes by fifteen minutes and moves the reminder', async () => {
    const { h, token, promise } = await promised();
    h.clock.now = at(14, 31);
    const result = await act(h, token, promise.id, 'p_snooze');
    expect(result.ok).toBe(true);
    expect(h.telegram.sent.at(-1)?.text).toBe('Need 15 more minutes, sorry.');
    expect(h.app.activity.promise(h.userId, promise.id)?.dueAt).toBe(at(14, 46));
    expect(h.calendar.patched).toHaveLength(1);
  });

  it('completes on call-now and on mark done', async () => {
    const { h, token, promise } = await promised();
    await act(h, token, promise.id, 'p_done');
    expect(h.telegram.sent).toHaveLength(1);
    expect(h.calendar.removed).toEqual([promise.eventId]);
    expect(await act(h, token, promise.id, 'p_call')).toMatchObject({ code: 'conflict' });
    expect(h.telegram.sent).toHaveLength(1);
  });

  it('says so when the reminder could not be saved', async () => {
    const { h, card, token } = await hero();
    h.calendar.state.failInsert = new GoogleError(500, 'x');
    const result = await tap(h, token, card.id, 'r1c3');
    expect(result).toMatchObject({
      ok: true,
      lines: ['Promise 2:31pm saved', 'No calendar reminder'],
    });
  });
});

describe('later, mute, unsend and meeting mode', () => {
  it('brings a "Later" card back after the meeting', async () => {
    const { h, card, token } = await hero();
    const result = await tap(h, token, card.id, 'later');
    expect(result).toMatchObject({ ok: true, lines: ['Back at 2:30pm'] });
    h.clock.now = at(14, 30);
    tickLater(h.app);
    expect(h.app.cards.get(h.userId, card.id)?.state).toBe('ready');
  });

  it('mutes a chat and makes it VIP from the menu', async () => {
    const { h, card, token } = await hero();
    await h.post(`/v1/glass/chats/${ADA}/vip`, token, { vip: true });
    expect(h.app.cards.chat(h.userId, ADA)?.vip).toBe(true);
    await h.post(`/v1/glass/chats/${ADA}/mute`, token, { minutes: 60 });
    expect(h.app.cards.get(h.userId, card.id)?.state).toBe('dismissed');
    expect(h.app.cards.chat(h.userId, ADA)?.mutedUntil).toBe(h.clock.now + 60 * MINUTE);
  });

  it('unsends within two minutes and removes the event (FR-TG-09)', async () => {
    const { h, card, token } = await hero();
    await tap(h, token, card.id, 'r1c1');
    const result = await (await h.post('/v1/glass/unsend-last', token)).json();
    expect(result).toMatchObject({
      ok: true,
      lines: ['Message deleted', 'Calendar event removed'],
    });
    expect(h.telegram.deleted).toEqual([[CONNECTION, [7001]]]);
    expect(h.calendar.removed).toHaveLength(1);
  });

  it('refuses to unsend after the window or without the right', async () => {
    const { h, card, token } = await hero();
    await tap(h, token, card.id, 'r1c2');
    h.app.db.prepare('UPDATE business_connections SET can_delete_sent_messages = 0').run();
    expect(await (await h.post('/v1/glass/unsend-last', token)).json()).toMatchObject({
      code: 'cannot_reply',
    });
    h.clock.now += 3 * MINUTE;
    expect(await (await h.post('/v1/glass/unsend-last', token)).json()).toMatchObject({
      title: 'TOO LATE',
    });
    expect(h.telegram.deleted).toHaveLength(0);
  });

  it('forces meeting mode off and surfaces held cards (FR-MEET-01)', async () => {
    const h = setup();
    await h.receive('FYI done', { chat: 911, from: 911, name: 'Kemi' });
    const token = h.pairDevice();
    await h.post('/v1/glass/meeting-mode', token, { on: false, minutes: 60 });
    await h.app.tasks.idle();
    const state = await json<StateSnapshot>(h.request('/v1/glass/state', { token }));
    expect(state.status.meeting).toMatchObject({ on: false, forced: true });
    expect(state.queue).toHaveLength(1);
  });
});

describe('a meeting that simply ends (FR-MEET-03, FR-TRI-04)', () => {
  it('surfaces held cards and reports the meeting over', async () => {
    const h = setup();
    const card = await h.receive('FYI done', { chat: 912, from: 912, name: 'Kemi' });
    const unsubscribe = h.app.bus.subscribe(h.userId, () => {});
    await tickMeetings(h.app);
    const cursor = h.app.activity.lastPushSeq(h.userId);
    h.clock.now = at(14, 31);
    h.app.calendar.invalidate(h.userId);
    await tickMeetings(h.app);
    unsubscribe();
    const events = h.app.bus.after(h.userId, cursor);
    expect(events.map((e) => e.type)).toEqual(['card.upsert', 'status.update']);
    expect(events[0]?.data).toMatchObject({ id: card.id });
    expect(events[1]?.data).toMatchObject({ meeting: { on: false }, waiting: 1 });
  });
});

describe('replies stay true while they wait', () => {
  it('redrafts a card once a time it names has passed', async () => {
    const { h, card } = await hero();
    tickStale(h.app);
    expect(h.app.cards.get(h.userId, card.id)?.revision).toBe(1);
    h.clock.now = at(14, 32);
    h.app.calendar.invalidate(h.userId);
    tickStale(h.app);
    await h.app.tasks.idle();
    const updated = h.app.cards.get(h.userId, card.id)!;
    expect(updated).toMatchObject({ revision: 2, state: 'ready' });
    for (const chip of updated.chips) expect(chip.label).not.toContain('2:31pm');
    expect(h.telegram.sent).toHaveLength(0);
  });

  it('says "no calendar" until one was connected, then asks to reconnect', async () => {
    const h = setup({ calendar: false });
    const token = h.pairDevice();
    const line = async () =>
      (await json<StateSnapshot>(h.request('/v1/glass/state', { token }))).status.line;
    expect(await line()).toBe('NO CALENDAR');
    h.app.users.saveGoogle(
      h.userId,
      { refreshToken: 'r', accessToken: 'a', expiresAt: h.clock.now + 3_600_000, scopes: 's' },
      h.clock.now,
    );
    h.app.users.markGoogleRevoked(h.userId, h.clock.now);
    expect(await line()).toBe('CALENDAR OFF - reconnect on phone');
  });
});
