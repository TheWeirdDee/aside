import type { ActResult, PairStart, StateSnapshot } from '@aside/shared';
import { randomBytes } from 'node:crypto';
import { readdirSync, readFileSync } from 'node:fs';
import { join, relative } from 'node:path';
import { describe, expect, it } from 'vitest';
import { createCipher, normalizePairingCode, pairingCode, sha256 } from '../src/crypto.ts';
import { DAY, MINUTE } from '../src/domain.ts';
import { ConfigError, parseEnv } from '../src/env.ts';
import { createLogger } from '../src/log.ts';
import { purge } from '../src/scheduler.ts';
import { ADA, json, NOW, OWNER, setup, type Harness } from './helpers.ts';

const ORIGIN = { Origin: 'https://aside.example' };

/** Signs in to the setup page the way a bot link does. */
async function session(h: Harness, userId = h.userId): Promise<string> {
  const token = h.app.auth.createSetupToken(userId, h.clock.now);
  const response = await h.request(`/setup?t=${token}`);
  expect(response.status).toBe(302);
  expect(response.headers.get('location')).toBe('/setup');
  const cookie = response.headers.get('set-cookie') ?? '';
  expect(cookie).toMatch(/HttpOnly/);
  expect(cookie).toMatch(/Secure/);
  expect(cookie).toMatch(/SameSite=Lax/);
  return cookie.split(';')[0]!;
}

const setupCall = (
  h: Harness,
  cookie: string,
  path: string,
  method = 'GET',
  body?: unknown,
  origin: Record<string, string> = ORIGIN,
) =>
  h.request(`/api/setup/${path}`, {
    method,
    headers: { Cookie: cookie, 'Content-Type': 'application/json', ...origin },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });

describe('encryption (SEC-03)', () => {
  const key = randomBytes(32).toString('base64');
  it('round-trips with a fresh IV each time', () => {
    const cipher = createCipher(key);
    const a = cipher.encrypt('secret message');
    const b = cipher.encrypt('secret message');
    expect(a.equals(b)).toBe(false);
    expect(a.subarray(0, 12).equals(b.subarray(0, 12))).toBe(false);
    expect(cipher.decrypt(a)).toBe('secret message');
  });
  it('detects tampering, truncation and the wrong key', () => {
    const cipher = createCipher(key);
    const blob = cipher.encrypt('secret');
    const tampered = Buffer.from(blob);
    tampered[14] = tampered[14]! ^ 1;
    expect(() => cipher.decrypt(tampered)).toThrow();
    expect(() => cipher.decrypt(blob.subarray(0, 10))).toThrow();
    expect(() => createCipher(randomBytes(32).toString('base64')).decrypt(blob)).toThrow();
    expect(() => createCipher('c2hvcnQ=')).toThrow();
  });
  it('makes codes from the unambiguous alphabet and normalises typing', () => {
    for (let i = 0; i < 50; i += 1) {
      expect(pairingCode()).toMatch(
        /^[ACDEFGHJKMNPQRTUVWXY34679]{3}-[ACDEFGHJKMNPQRTUVWXY34679]{3}$/,
      );
    }
    expect(normalizePairingCode(' k7q4mz ')).toBe('K7Q-4MZ');
  });
});

describe('configuration', () => {
  const valid = {
    ASIDE_ORIGIN: 'https://aside.example/path',
    ASIDE_DATA_KEY: randomBytes(32).toString('base64'),
    TG_BOT_TOKEN: `123456:${'a'.repeat(35)}`,
    TG_BOT_USERNAME: 'aside_bot',
    TG_WEBHOOK_SECRET: 'a'.repeat(32),
    TG_WEBHOOK_PATH_SECRET: 'b'.repeat(32),
  };
  it('accepts a complete configuration and keeps only the origin', () => {
    expect(parseEnv(valid).ASIDE_ORIGIN).toBe('https://aside.example');
    expect(parseEnv(valid).GOOGLE_CLIENT_ID).toBeNull();
  });
  it('names the broken variable without printing any value', () => {
    for (const [name, value] of [
      ['ASIDE_DATA_KEY', 'not-a-key'],
      ['TG_BOT_TOKEN', 'oops-value'],
      ['TG_WEBHOOK_SECRET', undefined],
      ['ASIDE_ORIGIN', 'http://insecure.example'],
    ] as const) {
      let message = '';
      try {
        parseEnv({ ...valid, [name]: value });
      } catch (error) {
        expect(error).toBeInstanceOf(ConfigError);
        message = (error as Error).message;
      }
      expect(message).toContain(name);
      expect(message).not.toContain('oops-value');
    }
  });
  it('allows plain http only for local polling', () => {
    const local = { ...valid, ASIDE_ORIGIN: 'http://localhost:8787', TG_UPDATE_MODE: 'polling' };
    expect(parseEnv(local).TG_UPDATE_MODE).toBe('polling');
    expect(() => parseEnv({ ...local, NODE_ENV: 'production' })).toThrow(ConfigError);
  });
});

describe('pairing (FR-PAIR-01..04)', () => {
  it('hands the token out once and stores only its hash', async () => {
    const h = setup();
    const start = await json<PairStart>(h.post('/v1/pair/start', ''));
    const status = () =>
      json<{ state?: string; deviceToken?: string; error?: { code: string } }>(
        h.request(`/v1/pair/status?pairingId=${start.pairingId}`),
      );
    expect(await status()).toEqual({ state: 'pending' });
    const cookie = await session(h);
    expect(
      (await setupCall(h, cookie, 'pair', 'POST', { code: start.code.toLowerCase() })).status,
    ).toBe(200);
    const claimed = await status();
    expect(claimed.state).toBe('claimed');
    expect((await status()).error?.code).toBe('expired');
    const row = h.app.db.prepare('SELECT token_hash FROM devices').get() as { token_hash: string };
    expect(row.token_hash).toBe(sha256(claimed.deviceToken!));
    expect((await h.request('/v1/glass/state', { token: claimed.deviceToken })).status).toBe(200);
  });

  it('expires codes and refuses a second claim', async () => {
    const h = setup();
    const pairing = h.app.auth.startPairing(h.clock.now);
    expect(h.app.auth.claimPairing(pairing.code, h.userId, h.clock.now + 11 * MINUTE)).toBe(false);
    expect(h.app.auth.claimPairing(pairing.code, h.userId, h.clock.now)).toBe(true);
    expect(h.app.auth.claimPairing(pairing.code, h.userId, h.clock.now)).toBe(false);
  });

  it('limits wrong codes and pairing starts (SEC-08)', async () => {
    const h = setup();
    const cookie = await session(h);
    for (let i = 0; i < 5; i += 1) {
      expect((await setupCall(h, cookie, 'pair', 'POST', { code: 'AAA-AAA' })).status).toBe(404);
    }
    const good = h.app.auth.startPairing(h.clock.now);
    expect((await setupCall(h, cookie, 'pair', 'POST', { code: good.code })).status).toBe(429);
    const statuses = [];
    for (let i = 0; i < 11; i += 1) statuses.push((await h.post('/v1/pair/start', '')).status);
    expect(statuses.filter((s) => s === 429)).toHaveLength(1);
  });

  it('cuts off a revoked device (FR-PAIR-05)', async () => {
    const h = setup();
    const token = h.pairDevice();
    const cookie = await session(h);
    const state = await json<{ devices: Array<{ id: string }> }>(setupCall(h, cookie, 'state'));
    const id = state.devices[0]!.id;
    expect((await setupCall(h, cookie, `devices/${id}/revoke`, 'POST')).status).toBe(200);
    expect((await h.request('/v1/glass/state', { token })).status).toBe(401);
  });
});

describe('glass API ownership (SEC-09)', () => {
  async function twoUsers() {
    const h = setup();
    const card = await h.receive('did you see the contract?');
    const owner = h.pairDevice();
    await h.post(`/v1/glass/cards/${card.id}/act`, owner, {
      chipId: 'r1c1',
      clientActionId: h.actionId(),
    });
    await h.app.tasks.idle();
    const second = await h.receive('can we jump on a call at 3?');
    const promise = h.app.activity.openPromises(h.userId)[0]!;
    const intruder = h.app.users.upsert(
      { tgUserId: 4242, username: null, displayName: 'Mallory' },
      h.clock.now,
    );
    return {
      h,
      second,
      promise,
      token: h.pairDevice(intruder.id),
      sentBefore: h.telegram.sent.length,
    };
  }

  it('hides another user’s cards, chats and promises from every route', async () => {
    const { h, second, promise, token, sentBefore } = await twoUsers();
    const body = { chipId: 'r1c1', clientActionId: h.actionId() };
    const calls: Array<[string, unknown]> = [
      [`/v1/glass/cards/${second.id}/act`, body],
      [`/v1/glass/voice/${second.id}/act`, body],
      [`/v1/glass/cards/${second.id}/read`, {}],
      [`/v1/glass/promises/${promise.id}/act`, { ...body, chipId: 'p_call' }],
      [`/v1/glass/chats/${ADA}/mute`, { minutes: 60 }],
      [`/v1/glass/chats/${ADA}/vip`, { vip: true }],
    ];
    for (const [path, payload] of calls) {
      expect((await h.post(path, token, payload)).status, path).toBe(404);
    }
    expect((await json<ActResult>(h.post('/v1/glass/unsend-last', token))).ok).toBe(false);
    const state = await json<StateSnapshot>(h.request('/v1/glass/state', { token }));
    expect(state).toMatchObject({ queue: [], promisesDue: [], recent: [] });
    const poll = await h.request(`/v1/glass/state`, { token });
    expect(JSON.stringify(await poll.json())).not.toContain('ADA');
    expect(h.telegram.sent).toHaveLength(sentBefore);
    expect(h.app.cards.get(h.userId, second.id)?.state).toBe('ready');
    expect(h.telegram.deleted).toHaveLength(0);
  });

  it('requires a valid token and never sends reply text to the glasses', async () => {
    const { h } = await twoUsers();
    for (const token of ['', 'x'.repeat(43)]) {
      expect((await h.request('/v1/glass/state', { token })).status).toBe(401);
    }
    const state = await (await h.request('/v1/glass/state', { token: h.pairDevice() })).text();
    expect(state).not.toContain('{{MEET_LINK}}');
    expect(state).not.toContain("Here's the link");
  });

  it('validates input and answers preflight with the allowed headers', async () => {
    const h = setup();
    const card = await h.receive('hello there friend');
    const token = h.pairDevice();
    const bad = await h.post(`/v1/glass/cards/${card.id}/act`, token, {
      chipId: 'r1c1',
      clientActionId: 'not-a-uuid',
    });
    expect(bad.status).toBe(400);
    expect(bad.headers.get('access-control-allow-origin')).toBe('*');
    const preflight = await h.request('/v1/glass/state', {
      method: 'OPTIONS',
      headers: { Origin: 'https://app.example', 'Access-Control-Request-Method': 'GET' },
    });
    expect(preflight.headers.get('access-control-allow-headers')).toContain('Authorization');
    expect(preflight.headers.get('access-control-allow-credentials')).toBeNull();
  });
});

describe('push (PRD 13)', () => {
  it('resumes a stream from the cursor', async () => {
    const h = setup();
    const token = h.pairDevice();
    await h.receive('call at 3?');
    const all = h.app.bus.after(h.userId, 0);
    const cursor = all[0]!.seq;
    const response = await h.request(`/v1/glass/stream?cursor=${cursor}`, { token });
    expect(response.headers.get('content-type')).toContain('text/event-stream');
    const reader = response.body!.getReader();
    let text = '';
    while (!text.includes(`id: ${all.at(-1)!.seq}\n`)) {
      const { value, done } = await reader.read();
      if (done) break;
      text += new TextDecoder().decode(value);
    }
    expect(text).toContain('event: ping');
    expect(text).not.toContain(`id: ${cursor}\n`);
    expect(text).toContain('event: card.upsert');
    // The present status arrives on connect, without moving the cursor.
    expect(text).toContain('event: ping\ndata: {}\n\nevent: status.update\n');
    await reader.cancel();
    h.app.bus.close();
  });

  it('long-polls until something happens', async () => {
    const h = setup();
    const token = h.pairDevice();
    const cursor = h.app.activity.lastPushSeq(h.userId);
    const pending = h.request(`/v1/glass/poll?cursor=${cursor}`, { token });
    await new Promise((resolve) => setTimeout(resolve, 30));
    h.app.bus.publish(h.userId, 'card.remove', { id: 'crd_x' });
    const body = await json<{ events: unknown[]; cursor: number }>(pending);
    expect(body.events).toEqual([{ seq: cursor + 1, type: 'card.remove', data: { id: 'crd_x' } }]);
    expect(body.cursor).toBe(cursor + 1);
  });

  it('refuses oversized request bodies', async () => {
    const h = setup();
    const token = h.pairDevice();
    const response = await h.post('/v1/glass/meeting-mode', token, { pad: 'x'.repeat(40_000) });
    expect(response.status).toBe(413);
  });

  it('rejects a malformed cursor', async () => {
    const h = setup();
    const response = await h.request('/v1/glass/poll?cursor=abc', { token: h.pairDevice() });
    expect(response.status).toBe(400);
  });
});

describe('setup web (FR-SETUP, SEC-07, SEC-10)', () => {
  it('uses a link once and not after fifteen minutes', async () => {
    const h = setup();
    const token = h.app.auth.createSetupToken(h.userId, h.clock.now);
    h.clock.now += 16 * MINUTE;
    const expired = await h.request(`/setup?t=${token}`);
    expect(expired.headers.get('location')).toBe('/setup#link-expired');
    expect(expired.headers.get('set-cookie')).toBeNull();
  });

  it('requires a session, and this origin for changes', async () => {
    const h = setup();
    expect((await h.request('/api/setup/state')).status).toBe(401);
    const cookie = await session(h);
    const prefs = { ...h.user().prefs, defaultCallMins: 45 };
    for (const origin of [{}, { Origin: 'https://evil.example' }] as Array<
      Record<string, string>
    >) {
      expect((await setupCall(h, cookie, 'prefs', 'PUT', prefs, origin)).status).toBe(403);
    }
    expect(h.user().prefs.defaultCallMins).toBe(30);
    expect((await setupCall(h, cookie, 'prefs', 'PUT', prefs)).status).toBe(200);
    expect(h.user().prefs.defaultCallMins).toBe(45);
  });

  it('validates preferences', async () => {
    const h = setup();
    const cookie = await session(h);
    for (const patch of [
      { workStart: '19:00' },
      { tzOverride: 'Mars/Base' },
      { defaultCallMins: 20 },
      { workDays: [9] },
    ]) {
      const response = await setupCall(h, cookie, 'prefs', 'PUT', { ...h.user().prefs, ...patch });
      expect(response.status, JSON.stringify(patch)).toBe(400);
    }
  });

  it('sends security headers and never the calendar email or tokens', async () => {
    const h = setup();
    const page = await h.request('/setup');
    expect(page.headers.get('content-security-policy')).toContain("frame-ancestors 'none'");
    expect(page.headers.get('referrer-policy')).toBe('no-referrer');
    expect(page.headers.get('strict-transport-security')).toBeTruthy();
    const state = await (await setupCall(h, await session(h), 'state')).text();
    expect(state).not.toMatch(/refresh|access-0|email/i);
  });

  it('binds Google sign-in to the session with PKCE and state', async () => {
    const h = setup({ calendar: false });
    const cookie = await session(h);
    const start = await h.request('/auth/google/start', { headers: { Cookie: cookie } });
    const url = new URL(start.headers.get('location')!);
    const state = url.searchParams.get('state')!;
    expect(url.searchParams.get('code_challenge')).toBeTruthy();
    const other = await session(h);
    const stolen = await h.request(`/auth/google/callback?code=c&state=${state}`, {
      headers: { Cookie: other },
    });
    expect(stolen.headers.get('location')).toBe('/setup#calendar-error');
    const callback = () =>
      h.request(`/auth/google/callback?code=c&state=${state}`, { headers: { Cookie: cookie } });
    expect((await callback()).headers.get('location')).toBe('/setup#calendar-ok');
    expect((await callback()).headers.get('location')).toBe('/setup#calendar-error');
    await h.app.tasks.idle();
    expect(h.app.calendar.connected(h.userId)).toBe(true);
  });

  it('deletes everything only with the confirmation word (FR-PRIV-03)', async () => {
    let revoked = '';
    const h = setup({
      oauth: {
        authorizeUrl: () => '',
        exchange: () => Promise.reject(new Error('unused')),
        refresh: () => Promise.reject(new Error('unused')),
        revoke: async (token) => void (revoked = token),
      },
    });
    await h.receive('call at 3?');
    const token = h.pairDevice();
    const cookie = await session(h);
    expect((await setupCall(h, cookie, 'delete', 'POST', { confirm: 'delete' })).status).toBe(400);
    expect((await setupCall(h, cookie, 'delete', 'POST', { confirm: 'DELETE' })).status).toBe(200);
    expect(revoked).toBe('refresh-0');
    for (const table of [
      'users',
      'business_connections',
      'google_accounts',
      'devices',
      'cards',
      'card_messages',
      'chat_prefs',
      'push_events',
      'web_sessions',
      'actions_log',
      'promises',
      'sent_messages',
    ]) {
      expect(h.app.db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get(), table).toEqual({ n: 0 });
    }
    expect((await h.request('/v1/glass/state', { token })).status).toBe(401);
  });
});

describe('privacy (SEC-05, FR-PRIV-01, FR-PRIV-02)', () => {
  const SECRET = 'the-acquisition-price-is-confidential';

  const dump = (h: Harness): string => {
    const tables = h.app.db
      .prepare("SELECT name FROM sqlite_master WHERE type = 'table'")
      .all() as Array<{ name: string }>;
    return tables
      .flatMap((t) => h.app.db.prepare(`SELECT * FROM ${t.name}`).all() as object[])
      .flatMap((row): unknown[] => Object.values(row))
      .map((v) => (Buffer.isBuffer(v) ? v.toString('latin1') : String(v)))
      .join('\n');
  };

  it('keeps no message text, reply or token in plain form', async () => {
    const h = setup();
    const card = await h.receive(SECRET);
    await h.post(`/v1/glass/cards/${card.id}/act`, h.pairDevice(), {
      chipId: 'r1c1',
      clientActionId: h.actionId(),
    });
    await h.app.tasks.idle();
    const stored = dump(h);
    expect(stored).not.toContain(SECRET);
    expect(stored).not.toContain("I'll get back to you");
    expect(stored).not.toContain('refresh-0');
  });

  it('deletes message content within 24 hours', async () => {
    const h = setup();
    const card = await h.receive(SECRET);
    h.clock.now = NOW + DAY - 20 * MINUTE;
    purge(h.app);
    expect(h.app.cards.get(h.userId, card.id)?.text).toContain(SECRET);
    h.clock.now = NOW + DAY - 5 * MINUTE;
    purge(h.app);
    expect(h.app.cards.get(h.userId, card.id)).toMatchObject({
      state: 'expired',
      text: null,
      excerpt: null,
      chips: [],
    });
    // Only the content-free instruction to clear the screen remains.
    expect(h.app.bus.after(h.userId, 0).map((e) => [e.type, e.data])).toEqual([
      ['card.remove', { id: card.id }],
    ]);
    h.clock.now = NOW + 8 * DAY;
    purge(h.app);
    expect(h.app.cards.get(h.userId, card.id)).toBeNull();
  });

  it('logs no message text, reply, token or link', async () => {
    const logs: string[] = [];
    const h = setup({ logs });
    const card = await h.receive(`${SECRET} call at 3?`);
    const token = h.pairDevice();
    await h.post(`/v1/glass/cards/${card.id}/act`, token, {
      chipId: 'r1c1',
      clientActionId: h.actionId(),
    });
    await h.app.tasks.idle();
    const text = logs.join('');
    expect(text).toContain('card.ready');
    expect(text).toContain('act.done');
    for (const hidden of [
      SECRET,
      token,
      'meet.google.com',
      "Here's the link",
      String(OWNER) + ':',
    ]) {
      expect(text).not.toContain(hidden);
    }
  });

  it('redacts secret fields even if a caller passes them', () => {
    const lines: string[] = [];
    const log = createLogger('info', { write: (line: string) => void lines.push(line) });
    log.info({ text: SECRET, nested: { refresh_token: SECRET, chips: [SECRET] } }, 'x');
    expect(lines.join('')).not.toContain(SECRET);
  });
});

describe('send requires a tap (P1)', () => {
  it('calls the business send only from tap handlers', () => {
    const root = join(import.meta.dirname, '..', 'src');
    const files = readdirSync(root, { recursive: true, encoding: 'utf8' }).filter((f) =>
      f.endsWith('.ts'),
    );
    const users = (pattern: RegExp): string[] =>
      files
        .filter((f) => pattern.test(readFileSync(join(root, f), 'utf8')))
        .map((f) => relative(root, join(root, f)).replaceAll('\\', '/'))
        .sort();
    expect(users(/telegram\.send\(/)).toEqual(['actions/send.ts']);
    expect(users(/\.sendMessage\(/)).toEqual(['telegram/port.ts']);
    expect(users(/sendAsOwner\(/)).toEqual([
      'actions/act.ts',
      'actions/book.ts',
      'actions/promise.ts',
      'actions/send.ts',
    ]);
    // Those handlers are reachable only from the authenticated glass routes.
    expect(users(/actOnCard\(|actOnPromise\(/)).toEqual([
      'actions/act.ts',
      'actions/promise.ts',
      'routes/glass.ts',
    ]);
  });
});

describe('changing preferences', () => {
  it('rewords waiting replies in the new time zone', async () => {
    const h = setup({ calendar: false });
    const card = await h.receive('did you see the contract?');
    // No zone is known yet, so the time is stated in UTC.
    expect(card.chips[0]?.text).toContain('(UTC)');
    const cookie = await session(h);
    const prefs = { ...h.user().prefs, browserTz: 'Africa/Lagos' };
    expect((await setupCall(h, cookie, 'prefs', 'PUT', prefs)).status).toBe(200);
    await h.app.tasks.idle();
    const updated = h.app.cards.get(h.userId, card.id)!;
    expect(updated.revision).toBe(2);
    expect(updated.chips[0]?.text).toContain('(WAT)');
  });
});
