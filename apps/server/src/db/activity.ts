/** Promises, sent messages, the action log, push events and update de-duplication. */
import type { ChipKind, ActResult, PushEventType, RecentAction } from '@aside/shared';
import type { Db } from './db.ts';
import type { Cipher } from '../crypto.ts';

export interface PromiseRecord {
  id: string;
  userId: number;
  cardId: string | null;
  chatId: number;
  connectionId: string;
  counterpart: string;
  summary: string | null;
  dueAt: number;
  eventId: string | null;
  status: 'open' | 'done' | 'cancelled';
  notifiedAt: number | null;
  createdAt: number;
}

export interface SentRecord {
  id: string;
  userId: number;
  cardId: string | null;
  connectionId: string;
  chatId: number;
  messageIds: number[];
  eventId: string | null;
  promiseId: string | null;
  sentAt: number;
}

export interface ActionTimings {
  ingest?: number;
  ready?: number;
  tap?: number;
  eventCreated?: number;
  meetReady?: number;
  tgSent?: number;
  done?: number;
}

export interface StoredPush {
  seq: number;
  type: PushEventType;
  data: unknown;
}

interface PromiseRow {
  id: string;
  user_id: number;
  card_id: string | null;
  tg_chat_id: number;
  connection_id: string;
  counterpart: string;
  summary_enc: Buffer | null;
  due_at: number;
  gcal_event_id: string | null;
  status: PromiseRecord['status'];
  notified_at: number | null;
  created_at: number;
}

interface SentRow {
  id: string;
  user_id: number;
  card_id: string | null;
  connection_id: string;
  tg_chat_id: number;
  tg_message_ids: string;
  gcal_event_id: string | null;
  promise_id: string | null;
  sent_at: number;
}

export function activityRepo(db: Db, cipher: Cipher) {
  const toPromise = (r: PromiseRow): PromiseRecord => ({
    id: r.id,
    userId: r.user_id,
    cardId: r.card_id,
    chatId: r.tg_chat_id,
    connectionId: r.connection_id,
    counterpart: r.counterpart,
    summary: r.summary_enc ? cipher.decrypt(r.summary_enc) : null,
    dueAt: r.due_at,
    eventId: r.gcal_event_id,
    status: r.status,
    notifiedAt: r.notified_at,
    createdAt: r.created_at,
  });
  const toSent = (r: SentRow): SentRecord => ({
    id: r.id,
    userId: r.user_id,
    cardId: r.card_id,
    connectionId: r.connection_id,
    chatId: r.tg_chat_id,
    messageIds: JSON.parse(r.tg_message_ids) as number[],
    eventId: r.gcal_event_id,
    promiseId: r.promise_id,
    sentAt: r.sent_at,
  });
  const promises = (sql: string, ...params: unknown[]): PromiseRecord[] =>
    (db.prepare(sql).all(...params) as PromiseRow[]).map(toPromise);

  return {
    openPromise(userId: number, chatId: number): PromiseRecord | null {
      return (
        promises(
          `SELECT * FROM promises WHERE user_id = ? AND tg_chat_id = ? AND status = 'open'`,
          userId,
          chatId,
        )[0] ?? null
      );
    },
    promise(userId: number, id: string): PromiseRecord | null {
      return promises('SELECT * FROM promises WHERE id = ? AND user_id = ?', id, userId)[0] ?? null;
    },
    openPromises(userId: number): PromiseRecord[] {
      return promises(
        `SELECT * FROM promises WHERE user_id = ? AND status = 'open' ORDER BY due_at`,
        userId,
      );
    },
    unnotifiedDue(now: number): PromiseRecord[] {
      return promises(
        `SELECT * FROM promises WHERE status = 'open' AND notified_at IS NULL AND due_at <= ?`,
        now,
      );
    },
    insertPromise(p: Omit<PromiseRecord, 'status' | 'notifiedAt'>): void {
      db.prepare(
        `INSERT INTO promises
           (id, user_id, card_id, tg_chat_id, connection_id, counterpart, summary_enc, due_at,
            gcal_event_id, status, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'open', ?, ?)`,
      ).run(
        p.id,
        p.userId,
        p.cardId,
        p.chatId,
        p.connectionId,
        p.counterpart,
        p.summary ? cipher.encrypt(p.summary) : null,
        p.dueAt,
        p.eventId,
        p.createdAt,
        p.createdAt,
      );
    },
    reschedulePromise(
      id: string,
      change: { dueAt: number; summary: string | null; eventId: string | null },
      now: number,
    ): void {
      db.prepare(
        `UPDATE promises SET due_at = ?, summary_enc = ?, gcal_event_id = ?, notified_at = NULL,
           updated_at = ? WHERE id = ?`,
      ).run(
        change.dueAt,
        change.summary ? cipher.encrypt(change.summary) : null,
        change.eventId,
        now,
        id,
      );
    },
    setPromiseNotified(id: string, now: number): void {
      db.prepare('UPDATE promises SET notified_at = ? WHERE id = ?').run(now, id);
    },
    closePromise(id: string, status: 'done' | 'cancelled', now: number): void {
      db.prepare('UPDATE promises SET status = ?, updated_at = ? WHERE id = ?').run(
        status,
        now,
        id,
      );
    },

    recordSent(s: SentRecord): void {
      db.prepare(
        `INSERT INTO sent_messages
           (id, user_id, card_id, connection_id, tg_chat_id, tg_message_ids, gcal_event_id,
            promise_id, sent_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      ).run(
        s.id,
        s.userId,
        s.cardId,
        s.connectionId,
        s.chatId,
        JSON.stringify(s.messageIds),
        s.eventId,
        s.promiseId,
        s.sentAt,
      );
    },
    addSentMessage(id: string, messageId: number): void {
      db.prepare(
        `UPDATE sent_messages SET tg_message_ids = json_insert(tg_message_ids, '$[#]', ?)
         WHERE id = ?`,
      ).run(messageId, id);
    },
    sent(id: string): SentRecord | null {
      const r = db.prepare('SELECT * FROM sent_messages WHERE id = ?').get(id) as
        SentRow | undefined;
      return r ? toSent(r) : null;
    },
    lastSent(userId: number, since: number): SentRecord | null {
      const r = db
        .prepare(
          `SELECT * FROM sent_messages WHERE user_id = ? AND sent_at >= ?
           ORDER BY sent_at DESC LIMIT 1`,
        )
        .get(userId, since) as SentRow | undefined;
      return r ? toSent(r) : null;
    },
    wasSentByAside(connectionId: string, chatId: number, messageId: number): boolean {
      const row = db
        .prepare(
          `SELECT 1 FROM sent_messages, json_each(sent_messages.tg_message_ids)
           WHERE connection_id = ? AND tg_chat_id = ? AND json_each.value = ? LIMIT 1`,
        )
        .get(connectionId, chatId, messageId);
      return row !== undefined;
    },
    deleteSent(id: string): void {
      db.prepare('DELETE FROM sent_messages WHERE id = ?').run(id);
    },

    /** Reserves a client action id. Returns the stored result for a repeat. */
    beginAction(a: {
      id: string;
      userId: number;
      cardId: string | null;
      clientActionId: string;
      action: string;
      chipKind: ChipKind;
      chipIndex: number;
      chipsSource: string | null;
      timings: ActionTimings;
      now: number;
    }): { fresh: true } | { fresh: false; result: ActResult | null } {
      const inserted = db
        .prepare(
          `INSERT OR IGNORE INTO actions_log
             (id, user_id, card_id, client_action_id, action, chip_kind, chip_index, chips_source,
              result, t_ingest, t_ready, t_tap, created_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'pending', ?, ?, ?, ?)`,
        )
        .run(
          a.id,
          a.userId,
          a.cardId,
          a.clientActionId,
          a.action,
          a.chipKind,
          a.chipIndex,
          a.chipsSource,
          a.timings.ingest ?? null,
          a.timings.ready ?? null,
          a.timings.tap ?? null,
          a.now,
        );
      if (inserted.changes === 1) return { fresh: true };
      const row = db
        .prepare('SELECT result_json FROM actions_log WHERE user_id = ? AND client_action_id = ?')
        .get(a.userId, a.clientActionId) as { result_json: string | null };
      return {
        fresh: false,
        result: row.result_json ? (JSON.parse(row.result_json) as ActResult) : null,
      };
    },
    finishAction(
      userId: number,
      clientActionId: string,
      result: ActResult,
      t: ActionTimings,
    ): void {
      db.prepare(
        `UPDATE actions_log SET result = ?, result_json = ?, t_event_created = ?,
           t_meet_ready = ?, t_tg_sent = ?, t_done = ?
         WHERE user_id = ? AND client_action_id = ?`,
      ).run(
        result.ok ? 'ok' : (result.code ?? 'error'),
        JSON.stringify(result),
        t.eventCreated ?? null,
        t.meetReady ?? null,
        t.tgSent ?? null,
        t.done ?? null,
        userId,
        clientActionId,
      );
    },
    pendingActions(): Array<{ userId: number; clientActionId: string; kind: ChipKind }> {
      return db
        .prepare(
          `SELECT user_id AS userId, client_action_id AS clientActionId, chip_kind AS kind
           FROM actions_log WHERE result = 'pending'`,
        )
        .all() as Array<{ userId: number; clientActionId: string; kind: ChipKind }>;
    },
    recentActions(userId: number, limit: number): RecentAction[] {
      const rows = db
        .prepare(
          `SELECT created_at, result, result_json FROM actions_log
           WHERE user_id = ? AND result_json IS NOT NULL
           ORDER BY created_at DESC, rowid DESC LIMIT ?`,
        )
        .all(userId, limit) as Array<{ created_at: number; result: string; result_json: string }>;
      return rows.map((r) => ({
        at: r.created_at,
        ok: r.result === 'ok',
        summary: (JSON.parse(r.result_json) as ActResult).title,
      }));
    },

    addPush(userId: number, type: PushEventType, data: unknown, now: number): number {
      const result = db
        .prepare(
          'INSERT INTO push_events (user_id, type, payload_enc, created_at) VALUES (?, ?, ?, ?)',
        )
        .run(userId, type, cipher.encrypt(JSON.stringify(data)), now);
      return Number(result.lastInsertRowid);
    },
    pushesAfter(userId: number, cursor: number, limit = 200): StoredPush[] {
      const rows = db
        .prepare(
          `SELECT seq, type, payload_enc FROM push_events
           WHERE user_id = ? AND seq > ? ORDER BY seq LIMIT ?`,
        )
        .all(userId, cursor, limit) as Array<{
        seq: number;
        type: PushEventType;
        payload_enc: Buffer;
      }>;
      return rows.map((r) => ({
        seq: r.seq,
        type: r.type,
        data: JSON.parse(cipher.decrypt(r.payload_enc)) as unknown,
      }));
    },
    lastPushSeq(userId: number): number {
      const row = db
        .prepare('SELECT COALESCE(MAX(seq), 0) AS seq FROM push_events WHERE user_id = ?')
        .get(userId) as { seq: number };
      return row.seq;
    },

    updateSeen(updateId: number): boolean {
      return db.prepare('SELECT 1 FROM tg_updates WHERE update_id = ?').get(updateId) !== undefined;
    },
    markUpdate(updateId: number, now: number): void {
      db.prepare('INSERT OR IGNORE INTO tg_updates (update_id, received_at) VALUES (?, ?)').run(
        updateId,
        now,
      );
    },

    purge(cutoff: number, oldCutoff: number): void {
      db.prepare('DELETE FROM push_events WHERE created_at < ?').run(cutoff);
      db.prepare('UPDATE promises SET summary_enc = NULL WHERE created_at < ?').run(cutoff);
      db.prepare(`DELETE FROM promises WHERE status != 'open' AND updated_at < ?`).run(oldCutoff);
      db.prepare('DELETE FROM sent_messages WHERE sent_at < ?').run(oldCutoff);
      db.prepare('DELETE FROM tg_updates WHERE received_at < ?').run(oldCutoff);
    },
  };
}

export type ActivityRepo = ReturnType<typeof activityRepo>;
