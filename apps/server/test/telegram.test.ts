import type { StateSnapshot } from '@aside/shared';
import { Api, GrammyError, HttpError } from 'grammy';
import type { Update } from 'grammy/types';
import { describe, expect, it } from 'vitest';
import {
  classifyTelegramError,
  createTelegram,
  TelegramError,
  toConnectionInfo,
} from '../src/telegram/port.ts';
import { processUpdate } from '../src/telegram/updates.ts';
import { ADA, at, CONNECTION, json, NOW, OWNER, setup } from './helpers.ts';

const SECRET_PATH = '/tg/webhook/path-secret-0123456789';
const HEADER = { 'X-Telegram-Bot-Api-Secret-Token': 'header-secret-0123456789' };

describe('webhook (FR-TG-01, SEC-02)', () => {
  const body = JSON.stringify({ update_id: 1 });

  it('rejects a wrong path, a wrong header and a missing header', async () => {
    const h = setup();
    for (const [path, headers] of [
      ['/tg/webhook/wrong', HEADER],
      [SECRET_PATH, { 'X-Telegram-Bot-Api-Secret-Token': 'wrong' }],
      [SECRET_PATH, {}],
    ] as const) {
      const response = await h.request(path, { method: 'POST', headers, body });
      expect(response.status).toBe(401);
    }
  });

  it('accepts a signed update', async () => {
    const h = setup();
    const update = { update_id: 9, business_message: h.message('hello there') };
    const response = await h.request(SECRET_PATH, {
      method: 'POST',
      headers: HEADER,
      body: JSON.stringify(update),
    });
    expect(response.status).toBe(200);
    await h.app.tasks.idle();
    expect(h.app.cards.open(h.userId)).toHaveLength(1);
  });

  it('processes a redelivered update once', async () => {
    const h = setup();
    const update = {
      update_id: 77,
      business_message: h.message('can we talk?') as Update['business_message'],
    };
    await processUpdate(h.app, update);
    await processUpdate(h.app, update);
    // The same message under a new update id must not create a second card either.
    await processUpdate(h.app, { ...update, update_id: 78 });
    await h.app.tasks.idle();
    expect(h.app.cards.open(h.userId)).toHaveLength(1);
  });

  it('asks Telegram to redeliver when processing fails', async () => {
    const h = setup();
    const update = {
      update_id: 5,
      business_message: h.message('hi', { business_connection_id: 'bc_unknown' }),
    };
    const response = await h.request(SECRET_PATH, {
      method: 'POST',
      headers: HEADER,
      body: JSON.stringify(update),
    });
    expect(response.status).toBe(500);
    expect(h.app.activity.updateSeen(5)).toBe(false);
  });
});

describe('business connection (FR-TG-02)', () => {
  const connection = (over: Record<string, unknown> = {}) => ({
    business_connection: {
      id: CONNECTION,
      user: { id: OWNER, is_bot: false, first_name: 'George' },
      user_chat_id: OWNER,
      date: NOW / 1000,
      is_enabled: true,
      rights: { can_reply: true, can_read_messages: true },
      ...over,
    },
  });

  it('records rights and tells the owner when the connection changes', async () => {
    const h = setup();
    await h.deliver(connection({ is_enabled: false }) as never);
    expect(h.app.users.connection(CONNECTION)).toMatchObject({ enabled: false });
    expect(h.telegram.notices.at(-1)?.text).toMatch(/disconnected/);
    await h.deliver(connection({ rights: {} }) as never);
    expect(h.app.users.connection(CONNECTION)).toMatchObject({ enabled: true, canReply: false });
    expect(h.telegram.notices.at(-1)?.text).toMatch(/cannot reply/);
  });

  it('accepts either name for the delete right', () => {
    const base = connection().business_connection;
    for (const right of ['can_delete_sent_messages', 'can_delete_outgoing_messages']) {
      expect(toConnectionInfo({ ...base, rights: { [right]: true } }).canDeleteSent).toBe(true);
    }
    expect(toConnectionInfo({ ...base, rights: undefined }).canReply).toBe(false);
  });

  it('looks up a connection it has not seen', async () => {
    const h = setup();
    h.app.db.prepare('DELETE FROM business_connections').run();
    const card = await h.receive('can we jump on a call at 3?');
    expect(card.state).toBe('ready');
    expect(h.app.users.connection(CONNECTION)?.userId).toBe(h.userId);
  });

  it('makes a read-only card when replying is not allowed (FR-TG-11)', async () => {
    const h = setup();
    h.app.db.prepare('UPDATE business_connections SET can_reply = 0').run();
    const card = await h.receive('are you there?');
    expect(card.state).toBe('readonly');
  });
});

describe('incoming messages (FR-TG-03)', () => {
  it.each([
    [{ voice: {} }, '[voice message]'],
    [{ video_note: {} }, '[voice message]'],
    [{ sticker: {} }, '[sticker]'],
    [{ photo: [] }, '[photo]'],
    [{ document: {} }, '[file]'],
    [{ photo: [], caption: 'the signed copy' }, 'the signed copy'],
  ])('excerpts %o', async (media, excerpt) => {
    const h = setup();
    await h.deliver({ business_message: h.message(null, media as never) as never });
    expect(h.app.cards.open(h.userId)[0]?.excerpt).toBe(excerpt);
  });

  it('ignores muted chats, bots, old messages and disabled connections', async () => {
    const h = setup();
    await h.receive('first');
    h.app.cards.mute(h.userId, ADA, NOW + 3_600_000);
    await h.deliver({ business_message: h.message('muted') as never });
    await h.deliver({
      business_message: h.message('old', {
        chat: 901,
        from: 901,
        date: NOW / 1000 - 90_000,
      }) as never,
    });
    await h.deliver({
      business_message: h.message('bot', { chat: 902, from: 902, bot: true }) as never,
    });
    h.app.db.prepare('UPDATE business_connections SET is_enabled = 0').run();
    await h.deliver({ business_message: h.message('off', { chat: 903, from: 903 }) as never });
    expect(h.app.cards.open(h.userId)).toHaveLength(1);
  });

  it('merges a burst into one card about the latest message (FR-TRI-03)', async () => {
    const h = setup();
    for (const text of ['one', 'two', 'three', 'four']) await h.receive(text);
    const open = h.app.cards.open(h.userId);
    expect(open).toHaveLength(1);
    expect(open[0]).toMatchObject({ excerpt: 'four', mergedCount: 3, state: 'ready' });
  });

  it('redrafts an edited message and drops a deleted one (FR-TG-05, FR-TG-06)', async () => {
    const h = setup();
    const card = await h.receive('call at 3?');
    await h.deliver({
      edited_business_message: h.message('call at 4?', {
        message_id: card.messageId,
      }) as never,
    });
    const edited = h.app.cards.get(h.userId, card.id)!;
    expect(edited.revision).toBe(2);
    expect(edited.chips[0]?.label).toBe('Yes, 4pm works - send Meet link');
    await h.deliver({
      deleted_business_messages: {
        business_connection_id: CONNECTION,
        chat: { id: ADA, type: 'private', first_name: 'Ada' },
        message_ids: [card.messageId],
      },
    });
    expect(h.app.cards.get(h.userId, card.id)?.state).toBe('dismissed');
  });
});

describe('owner replies (FR-TG-04, FR-PROM-06)', () => {
  it('clears cards and keeps promises when the owner answers on the phone', async () => {
    const h = setup();
    const first = await h.receive('did you see the contract?');
    const token = h.pairDevice();
    await h.post(`/v1/glass/cards/${first.id}/act`, token, {
      chipId: 'r1c1',
      clientActionId: h.actionId(),
    });
    await h.app.tasks.idle();
    expect(h.app.activity.openPromises(h.userId)).toHaveLength(1);
    const second = await h.receive('hello?');
    h.clock.now += 60_000;
    await h.deliver({ business_message: h.message('on it', { from: OWNER }) as never });
    expect(h.app.cards.get(h.userId, second.id)?.state).toBe('answered_elsewhere');
    expect(h.app.activity.openPromises(h.userId)).toHaveLength(0);
    expect(h.calendar.removed).toHaveLength(1);
  });

  it('does not treat its own echo or an away message as the owner answering', async () => {
    const h = setup();
    const card = await h.receive('are you free at 4?');
    await h.deliver({
      business_message: h.message('echo', {
        from: OWNER,
        sender_business_bot: { id: 1, is_bot: true, first_name: 'Aside' },
      }) as never,
    });
    await h.deliver({
      business_message: h.message('away', { from: OWNER, is_from_offline: true }) as never,
    });
    expect(h.app.cards.get(h.userId, card.id)?.state).toBe('ready');
  });
});

describe('bot chat (FR-TG-10, PRD 7.7)', () => {
  const command = (text: string) => ({
    message: {
      message_id: 1,
      date: NOW / 1000,
      chat: { id: OWNER, type: 'private' },
      from: { id: OWNER, is_bot: false, first_name: 'George' },
      text,
    },
  });

  it('sends a single-use setup link', async () => {
    const h = setup();
    await h.deliver(command('/start') as never);
    const url = h.telegram.notices.at(-1)?.url ?? '';
    expect(url).toMatch(/^https:\/\/aside\.example\/setup\?t=/);
    const token = new URL(url).searchParams.get('t')!;
    expect(h.app.auth.consumeSetupToken(token, h.clock.now)).toBe(h.userId);
    expect(h.app.auth.consumeSetupToken(token, h.clock.now)).toBeNull();
  });

  it('reports status', async () => {
    const h = setup();
    await h.deliver(command('/status') as never);
    expect(h.telegram.notices.at(-1)?.text).toMatch(/connected, can reply/);
  });

  it('deletes only after confirmation from the owner', async () => {
    const h = setup();
    await h.receive('hello there');
    await h.deliver(command('/delete') as never);
    expect(h.telegram.notices.at(-1)?.choices).toEqual(['delete:yes', 'delete:no']);
    const callback = (from: number, chat: number) => ({
      callback_query: {
        id: 'q',
        from: { id: from, is_bot: false, first_name: 'x' },
        chat_instance: 'c',
        data: 'delete:yes',
        message: { message_id: 2, date: 0, chat: { id: chat, type: 'private' } },
      },
    });
    await h.deliver(callback(ADA, OWNER) as never);
    expect(h.app.users.get(h.userId)).not.toBeNull();
    await h.deliver(callback(OWNER, OWNER) as never);
    expect(h.app.users.get(h.userId)).toBeNull();
    expect(h.app.db.prepare('SELECT COUNT(*) AS n FROM cards').get()).toEqual({ n: 0 });
    expect(h.telegram.notices.at(-1)?.text).toMatch(/Chatbots/);
  });
});

describe('Bot API requests (FR-TG-07, PRD 15.1)', () => {
  const capture = (result: unknown = { message_id: 42 }) => {
    const calls: Array<{ method: string; payload: Record<string, unknown> }> = [];
    const api = new Api('1:token');
    api.config.use(async (_prev, method, payload) => {
      calls.push({ method, payload: payload });
      return { ok: true, result } as never;
    });
    return { calls, port: createTelegram(api) };
  };

  it('sends as the business account, quoting the original', async () => {
    const { calls, port } = capture();
    await expect(
      port.send({ connectionId: 'bc1', chatId: 9, text: 'Yes.', replyTo: 5 }),
    ).resolves.toBe(42);
    expect(calls[0]).toEqual({
      method: 'sendMessage',
      payload: {
        chat_id: 9,
        text: 'Yes.',
        business_connection_id: 'bc1',
        reply_parameters: { message_id: 5, allow_sending_without_reply: true },
        link_preview_options: { is_disabled: false },
      },
    });
  });

  it('marks read and deletes through the business methods', async () => {
    const { calls, port } = capture(true);
    await port.markRead('bc1', 9, 5);
    await port.deleteSent('bc1', [42]);
    expect(calls.map((c) => [c.method, c.payload])).toEqual([
      ['readBusinessMessage', { business_connection_id: 'bc1', chat_id: 9, message_id: 5 }],
      ['deleteBusinessMessages', { business_connection_id: 'bc1', message_ids: [42] }],
    ]);
  });

  it('keeps bot notices out of link previews so a setup link is not spent', async () => {
    const { calls, port } = capture();
    await port.notify(1, 'hi', { link: { text: 'Set up', url: 'https://a.example' } });
    expect(calls[0]?.payload.link_preview_options).toEqual({ is_disabled: true });
    expect(calls[0]?.payload.business_connection_id).toBeUndefined();
  });

  it('separates definite failures from unknown outcomes', () => {
    const grammy = (code: number, description: string, parameters = {}) =>
      new GrammyError(
        'x',
        { ok: false, error_code: code, description, parameters },
        'sendMessage',
        {},
      );
    expect(
      classifyTelegramError(grammy(400, 'Bad Request: BUSINESS_PEER_USAGE_MISSING')),
    ).toMatchObject({ kind: 'rejected', cannotReply: true });
    expect(classifyTelegramError(grammy(400, 'Bad Request: message is too long'))).toMatchObject({
      kind: 'rejected',
      cannotReply: false,
    });
    expect(classifyTelegramError(grammy(429, 'Too Many', { retry_after: 2 }))).toMatchObject({
      kind: 'rate_limited',
      retryAfter: 2,
    });
    expect(classifyTelegramError(grammy(502, 'Bad Gateway')).kind).toBe('unknown_outcome');
    const network = classifyTelegramError(new HttpError('bot1:secret failed', new Error()));
    expect(network.kind).toBe('unknown_outcome');
    expect(network.message).not.toContain('secret');
    expect(classifyTelegramError(new TelegramError('rejected', 'x')).kind).toBe('rejected');
  });
});

describe('queue timing', () => {
  it('holds low-priority cards during a meeting (FR-MEET-02)', async () => {
    const h = setup();
    await h.receive('FYI the deck is uploaded', { chat: 910, from: 910, name: 'Kemi' });
    await h.receive('call at 3?');
    const token = h.pairDevice();
    const during = await json<StateSnapshot>(h.request('/v1/glass/state', { token }));
    expect(during.queue.map((c) => c.headerName)).toEqual(['ADA OKAFOR']);
    expect(during.status).toMatchObject({ held: 1, waiting: 1 });
    expect(during.status.meeting).toMatchObject({ on: true, until: at(14, 30) });
    expect(during.status.line).toBe('BUSY TILL 2:30pm · 1 WAITING · Partner call');
  });
});

describe('setup link on a local server', () => {
  it('offers a copy button, since Telegram cannot link to localhost', async () => {
    const calls: Array<Record<string, unknown>> = [];
    const api = new Api('1:token');
    api.config.use(async (_prev, _method, payload) => {
      calls.push(payload);
      return { ok: true, result: { message_id: 1 } } as never;
    });
    await createTelegram(api).notify(1, 'text', {
      copy: { text: 'Copy setup link', value: 'http://localhost:8787/setup?t=x' },
    });
    expect(calls[0]?.reply_markup).toEqual({
      inline_keyboard: [
        [{ text: 'Copy setup link', copy_text: { text: 'http://localhost:8787/setup?t=x' } }],
      ],
    });
  });
});
