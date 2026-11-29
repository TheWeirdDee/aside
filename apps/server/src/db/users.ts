/** Users, Telegram Business connections and Google credentials. */
import type { Db } from './db.ts';
import { DEFAULT_PREFS, prefsSchema, type Prefs } from '../domain.ts';
import type { Cipher } from '../crypto.ts';

export interface User {
  id: number;
  tgUserId: number;
  tgUsername: string | null;
  displayName: string;
  prefs: Prefs;
  forcedOnUntil: number | null;
  forcedOffUntil: number | null;
  meetingEnd: number | null;
}

export interface Connection {
  id: string;
  userId: number;
  userChatId: number;
  enabled: boolean;
  canReply: boolean;
  canRead: boolean;
  canDeleteSent: boolean;
}

export interface GoogleAccount {
  userId: number;
  refreshToken: string;
  accessToken: string | null;
  accessExpiresAt: number | null;
  calendarTz: string | null;
  status: 'ok' | 'revoked';
}

interface UserRow {
  id: number;
  tg_user_id: number;
  tg_username: string | null;
  display_name: string;
  prefs_json: string;
  forced_on_until: number | null;
  forced_off_until: number | null;
  meeting_end: number | null;
}

interface ConnectionRow {
  id: string;
  user_id: number;
  user_chat_id: number;
  is_enabled: number;
  can_reply: number;
  can_read_messages: number;
  can_delete_sent_messages: number;
}

interface GoogleRow {
  user_id: number;
  refresh_token_enc: Buffer;
  access_token_enc: Buffer | null;
  access_expires_at: number | null;
  calendar_tz: string | null;
  status: 'ok' | 'revoked';
}

function readPrefs(json: string): Prefs {
  const stored = JSON.parse(json) as Partial<Prefs>;
  const merged = prefsSchema.safeParse({ ...DEFAULT_PREFS, ...stored });
  return merged.success ? merged.data : DEFAULT_PREFS;
}

const toUser = (r: UserRow): User => ({
  id: r.id,
  tgUserId: r.tg_user_id,
  tgUsername: r.tg_username,
  displayName: r.display_name,
  prefs: readPrefs(r.prefs_json),
  forcedOnUntil: r.forced_on_until,
  forcedOffUntil: r.forced_off_until,
  meetingEnd: r.meeting_end,
});

const toConnection = (r: ConnectionRow): Connection => ({
  id: r.id,
  userId: r.user_id,
  userChatId: r.user_chat_id,
  enabled: r.is_enabled === 1,
  canReply: r.can_reply === 1,
  canRead: r.can_read_messages === 1,
  canDeleteSent: r.can_delete_sent_messages === 1,
});

export function usersRepo(db: Db, cipher: Cipher) {
  const byId = db.prepare<[number], UserRow>('SELECT * FROM users WHERE id = ?');
  const byTg = db.prepare<[number], UserRow>('SELECT * FROM users WHERE tg_user_id = ?');

  return {
    get(id: number): User | null {
      const row = byId.get(id);
      return row ? toUser(row) : null;
    },
    byTelegramId(tgUserId: number): User | null {
      const row = byTg.get(tgUserId);
      return row ? toUser(row) : null;
    },
    upsert(
      input: { tgUserId: number; username: string | null; displayName: string },
      now: number,
    ): User {
      db.prepare(
        `INSERT INTO users (tg_user_id, tg_username, display_name, created_at, updated_at)
         VALUES (@tgUserId, @username, @displayName, @now, @now)
         ON CONFLICT (tg_user_id) DO UPDATE SET
           tg_username = excluded.tg_username,
           display_name = excluded.display_name,
           updated_at = excluded.updated_at`,
      ).run({ ...input, now });
      const row = byTg.get(input.tgUserId);
      if (!row) throw new Error('user upsert failed');
      return toUser(row);
    },
    setPrefs(id: number, prefs: Prefs, now: number): void {
      db.prepare('UPDATE users SET prefs_json = ?, updated_at = ? WHERE id = ?').run(
        JSON.stringify(prefs),
        now,
        id,
      );
    },
    setForced(id: number, onUntil: number | null, offUntil: number | null): void {
      db.prepare('UPDATE users SET forced_on_until = ?, forced_off_until = ? WHERE id = ?').run(
        onUntil,
        offUntil,
        id,
      );
    },
    setMeetingEnd(id: number, end: number | null): void {
      db.prepare('UPDATE users SET meeting_end = ? WHERE id = ?').run(end, id);
    },
    /** Removes the user and, by cascade, every row they own. */
    delete(id: number): void {
      db.prepare('DELETE FROM users WHERE id = ?').run(id);
    },

    saveConnection(c: Connection, now: number): void {
      db.prepare(
        `INSERT INTO business_connections
           (id, user_id, user_chat_id, is_enabled, can_reply, can_read_messages,
            can_delete_sent_messages, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT (id) DO UPDATE SET
           user_chat_id = excluded.user_chat_id,
           is_enabled = excluded.is_enabled,
           can_reply = excluded.can_reply,
           can_read_messages = excluded.can_read_messages,
           can_delete_sent_messages = excluded.can_delete_sent_messages,
           updated_at = excluded.updated_at`,
      ).run(
        c.id,
        c.userId,
        c.userChatId,
        Number(c.enabled),
        Number(c.canReply),
        Number(c.canRead),
        Number(c.canDeleteSent),
        now,
      );
    },
    connection(id: string): Connection | null {
      const row = db
        .prepare<[string], ConnectionRow>('SELECT * FROM business_connections WHERE id = ?')
        .get(id);
      return row ? toConnection(row) : null;
    },
    /** The user's current connection: an enabled one first, then the newest. */
    activeConnection(userId: number): Connection | null {
      const row = db
        .prepare<[number], ConnectionRow>(
          `SELECT * FROM business_connections WHERE user_id = ?
           ORDER BY is_enabled DESC, updated_at DESC LIMIT 1`,
        )
        .get(userId);
      return row ? toConnection(row) : null;
    },

    saveGoogle(
      userId: number,
      tokens: { refreshToken: string; accessToken: string; expiresAt: number; scopes: string },
      now: number,
    ): void {
      db.prepare(
        `INSERT INTO google_accounts
           (user_id, refresh_token_enc, access_token_enc, access_expires_at, scopes, status, updated_at)
         VALUES (?, ?, ?, ?, ?, 'ok', ?)
         ON CONFLICT (user_id) DO UPDATE SET
           refresh_token_enc = excluded.refresh_token_enc,
           access_token_enc = excluded.access_token_enc,
           access_expires_at = excluded.access_expires_at,
           scopes = excluded.scopes,
           status = 'ok',
           updated_at = excluded.updated_at`,
      ).run(
        userId,
        cipher.encrypt(tokens.refreshToken),
        cipher.encrypt(tokens.accessToken),
        tokens.expiresAt,
        tokens.scopes,
        now,
      );
    },
    google(userId: number): GoogleAccount | null {
      const r = db
        .prepare<[number], GoogleRow>('SELECT * FROM google_accounts WHERE user_id = ?')
        .get(userId);
      if (!r) return null;
      return {
        userId: r.user_id,
        refreshToken: cipher.decrypt(r.refresh_token_enc),
        accessToken: r.access_token_enc ? cipher.decrypt(r.access_token_enc) : null,
        accessExpiresAt: r.access_expires_at,
        calendarTz: r.calendar_tz,
        status: r.status,
      };
    },
    saveAccessToken(userId: number, token: string, expiresAt: number, now: number): void {
      db.prepare(
        `UPDATE google_accounts SET access_token_enc = ?, access_expires_at = ?, updated_at = ?
         WHERE user_id = ?`,
      ).run(cipher.encrypt(token), expiresAt, now, userId);
    },
    setCalendarTz(userId: number, tz: string): void {
      db.prepare('UPDATE google_accounts SET calendar_tz = ? WHERE user_id = ?').run(tz, userId);
    },
    markGoogleRevoked(userId: number, now: number): void {
      db.prepare(
        `UPDATE google_accounts SET status = 'revoked', access_token_enc = NULL, updated_at = ?
         WHERE user_id = ?`,
      ).run(now, userId);
    },
  };
}

export type UsersRepo = ReturnType<typeof usersRepo>;
