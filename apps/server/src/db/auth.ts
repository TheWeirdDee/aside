/** Setup links, web sessions, pairing codes and device tokens. Secrets are stored hashed. */
import type { Db } from './db.ts';
import type { Cipher } from '../crypto.ts';
import { newId, pairingCode, randomToken, sha256 } from '../crypto.ts';
import { DAY, MINUTE } from '../domain.ts';

export const SETUP_TOKEN_TTL = 15 * MINUTE;
export const SESSION_TTL = 7 * DAY;
export const PAIRING_TTL = 10 * MINUTE;

export interface Device {
  id: string;
  userId: number;
  createdAt: number;
  lastSeenAt: number | null;
}

export function authRepo(db: Db, cipher: Cipher) {
  return {
    createSetupToken(userId: number, now: number): string {
      const token = randomToken();
      db.prepare('INSERT INTO setup_tokens (token_hash, user_id, expires_at) VALUES (?, ?, ?)').run(
        sha256(token),
        userId,
        now + SETUP_TOKEN_TTL,
      );
      return token;
    },
    /** Single use: succeeds once, and only before expiry. */
    consumeSetupToken(token: string, now: number): number | null {
      const row = db
        .prepare(
          `UPDATE setup_tokens SET used_at = ?
           WHERE token_hash = ? AND used_at IS NULL AND expires_at > ?
           RETURNING user_id`,
        )
        .get(now, sha256(token), now) as { user_id: number } | undefined;
      return row?.user_id ?? null;
    },

    createSession(userId: number, now: number): string {
      const id = randomToken();
      db.prepare('INSERT INTO web_sessions (id_hash, user_id, expires_at) VALUES (?, ?, ?)').run(
        sha256(id),
        userId,
        now + SESSION_TTL,
      );
      return id;
    },
    sessionUser(sessionId: string, now: number): number | null {
      const row = db
        .prepare('SELECT user_id FROM web_sessions WHERE id_hash = ? AND expires_at > ?')
        .get(sha256(sessionId), now) as { user_id: number } | undefined;
      return row?.user_id ?? null;
    },
    setOauth(sessionId: string, state: string, verifier: string): void {
      db.prepare(
        `UPDATE web_sessions SET oauth_state_hash = ?, oauth_verifier_enc = ? WHERE id_hash = ?`,
      ).run(sha256(state), cipher.encrypt(verifier), sha256(sessionId));
    },
    /** Returns the PKCE verifier once, only when `state` matches this session. */
    takeOauth(sessionId: string, state: string): string | null {
      const take = db.transaction((): Buffer | null => {
        const row = db
          .prepare(
            `SELECT oauth_verifier_enc AS v FROM web_sessions
             WHERE id_hash = ? AND oauth_state_hash = ?`,
          )
          .get(sha256(sessionId), sha256(state)) as { v: Buffer | null } | undefined;
        if (!row?.v) return null;
        db.prepare(
          `UPDATE web_sessions SET oauth_state_hash = NULL, oauth_verifier_enc = NULL
           WHERE id_hash = ?`,
        ).run(sha256(sessionId));
        return row.v;
      });
      const blob = take();
      return blob ? cipher.decrypt(blob) : null;
    },

    startPairing(now: number): { pairingId: string; code: string; expiresAt: number } {
      const pairingId = randomToken(24);
      const expiresAt = now + PAIRING_TTL;
      for (let attempt = 0; attempt < 5; attempt += 1) {
        const code = pairingCode();
        const result = db
          .prepare('INSERT OR IGNORE INTO pairings (id, code_hash, expires_at) VALUES (?, ?, ?)')
          .run(pairingId, sha256(code), expiresAt);
        if (result.changes === 1) return { pairingId, code, expiresAt };
      }
      throw new Error('could not allocate a pairing code');
    },
    /** Binds an unclaimed, unexpired code to a user and creates the device. */
    claimPairing(code: string, userId: number, now: number): boolean {
      return db.transaction((): boolean => {
        const row = db
          .prepare(
            `SELECT id FROM pairings
             WHERE code_hash = ? AND expires_at > ? AND claimed_user_id IS NULL`,
          )
          .get(sha256(code), now) as { id: string } | undefined;
        if (!row) return false;
        const token = randomToken();
        db.prepare(
          'INSERT INTO devices (id, user_id, token_hash, created_at) VALUES (?, ?, ?, ?)',
        ).run(newId('dev'), userId, sha256(token), now);
        db.prepare(
          'UPDATE pairings SET claimed_user_id = ?, device_token_enc = ? WHERE id = ?',
        ).run(userId, cipher.encrypt(token), row.id);
        return true;
      })();
    },
    /** Hands the device token out exactly once. */
    collectPairing(
      pairingId: string,
      now: number,
    ): { state: 'pending' } | { state: 'claimed'; deviceToken: string } | { state: 'expired' } {
      return db.transaction(() => {
        const row = db.prepare('SELECT * FROM pairings WHERE id = ?').get(pairingId) as
          | { expires_at: number; claimed_user_id: number | null; device_token_enc: Buffer | null }
          | undefined;
        if (!row || row.expires_at <= now) return { state: 'expired' as const };
        if (row.claimed_user_id === null) return { state: 'pending' as const };
        if (!row.device_token_enc) return { state: 'expired' as const };
        db.prepare('UPDATE pairings SET device_token_enc = NULL WHERE id = ?').run(pairingId);
        return { state: 'claimed' as const, deviceToken: cipher.decrypt(row.device_token_enc) };
      })();
    },

    deviceByToken(token: string): Device | null {
      const r = db
        .prepare(
          `SELECT id, user_id AS userId, created_at AS createdAt, last_seen_at AS lastSeenAt
           FROM devices WHERE token_hash = ? AND revoked_at IS NULL`,
        )
        .get(sha256(token)) as Device | undefined;
      return r ?? null;
    },
    devices(userId: number): Device[] {
      return db
        .prepare(
          `SELECT id, user_id AS userId, created_at AS createdAt, last_seen_at AS lastSeenAt
           FROM devices WHERE user_id = ? AND revoked_at IS NULL ORDER BY created_at DESC`,
        )
        .all(userId) as Device[];
    },
    touchDevice(id: string, now: number): void {
      db.prepare('UPDATE devices SET last_seen_at = ? WHERE id = ?').run(now, id);
    },
    isDeviceActive(id: string): boolean {
      return (
        db.prepare('SELECT 1 FROM devices WHERE id = ? AND revoked_at IS NULL').get(id) !==
        undefined
      );
    },
    revokeDevice(userId: number, deviceId: string, now: number): boolean {
      return (
        db
          .prepare(
            `UPDATE devices SET revoked_at = ?
             WHERE id = ? AND user_id = ? AND revoked_at IS NULL`,
          )
          .run(now, deviceId, userId).changes === 1
      );
    },

    purge(now: number): void {
      db.prepare('DELETE FROM setup_tokens WHERE expires_at < ?').run(now);
      db.prepare('DELETE FROM web_sessions WHERE expires_at < ?').run(now);
      db.prepare('DELETE FROM pairings WHERE expires_at < ?').run(now);
    },
  };
}

export type AuthRepo = ReturnType<typeof authRepo>;
