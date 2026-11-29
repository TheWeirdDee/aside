/** Cards, the messages behind them, and per-chat preferences. */
import type { Intent, Priority } from '@aside/shared';
import type { Db } from './db.ts';
import type { Cipher } from '../crypto.ts';
import { OPEN_STATES, type CardState, type Failure, type PlannedChip } from '../domain.ts';

export interface Card {
  id: string;
  userId: number;
  connectionId: string;
  chatId: number;
  messageId: number;
  senderName: string;
  senderHandle: string | null;
  /** Null once purged. */
  text: string | null;
  excerpt: string | null;
  mergedCount: number;
  priority: Priority;
  intent: Intent | null;
  chips: PlannedChip[];
  chipsSource: 'llm' | 'template' | 'voice' | null;
  revision: number;
  state: CardState;
  failure: Failure | null;
  laterUntil: number | null;
  receivedAt: number;
  updatedAt: number;
}

export interface ChatPrefs {
  chatId: number;
  name: string | null;
  vip: boolean;
  mutedUntil: number | null;
}

interface CardRow {
  id: string;
  user_id: number;
  connection_id: string;
  tg_chat_id: number;
  tg_message_id: number;
  sender_name: string;
  sender_handle: string | null;
  text_enc: Buffer | null;
  excerpt_enc: Buffer | null;
  merged_count: number;
  priority: Priority;
  intent: Intent | null;
  chips_enc: Buffer | null;
  chips_source: Card['chipsSource'];
  revision: number;
  state: CardState;
  failure_json: string | null;
  later_until: number | null;
  received_at: number;
  updated_at: number;
}

const openList = OPEN_STATES.map((s) => `'${s}'`).join(',');

export function cardsRepo(db: Db, cipher: Cipher) {
  const decrypt = (blob: Buffer | null): string | null => (blob ? cipher.decrypt(blob) : null);

  const toCard = (r: CardRow): Card => ({
    id: r.id,
    userId: r.user_id,
    connectionId: r.connection_id,
    chatId: r.tg_chat_id,
    messageId: r.tg_message_id,
    senderName: r.sender_name,
    senderHandle: r.sender_handle,
    text: decrypt(r.text_enc),
    excerpt: decrypt(r.excerpt_enc),
    mergedCount: r.merged_count,
    priority: r.priority,
    intent: r.intent,
    chips: r.chips_enc ? (JSON.parse(cipher.decrypt(r.chips_enc)) as PlannedChip[]) : [],
    chipsSource: r.chips_source,
    revision: r.revision,
    state: r.state,
    failure: r.failure_json ? (JSON.parse(r.failure_json) as Failure) : null,
    laterUntil: r.later_until,
    receivedAt: r.received_at,
    updatedAt: r.updated_at,
  });

  const all = (sql: string, ...params: unknown[]): Card[] =>
    (db.prepare(sql).all(...params) as CardRow[]).map(toCard);

  const one = (sql: string, ...params: unknown[]): Card | null => all(sql, ...params)[0] ?? null;

  return {
    insert(
      c: {
        id: string;
        userId: number;
        connectionId: string;
        chatId: number;
        messageId: number;
        senderName: string;
        senderHandle: string | null;
        text: string;
        excerpt: string;
        priority: Priority;
        receivedAt: number;
      },
      now: number,
    ): void {
      db.transaction(() => {
        db.prepare(
          `INSERT INTO cards
             (id, user_id, connection_id, tg_chat_id, tg_message_id, sender_name, sender_handle,
              text_enc, excerpt_enc, priority, state, received_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'drafting', ?, ?)`,
        ).run(
          c.id,
          c.userId,
          c.connectionId,
          c.chatId,
          c.messageId,
          c.senderName,
          c.senderHandle,
          cipher.encrypt(c.text),
          cipher.encrypt(c.excerpt),
          c.priority,
          c.receivedAt,
          now,
        );
        db.prepare(
          `INSERT INTO card_messages (connection_id, tg_chat_id, tg_message_id, card_id)
           VALUES (?, ?, ?, ?)`,
        ).run(c.connectionId, c.chatId, c.messageId, c.id);
      })();
    },

    /** Ownership is part of every lookup made on behalf of a device (SEC-09). */
    get(userId: number, id: string): Card | null {
      return one('SELECT * FROM cards WHERE id = ? AND user_id = ?', id, userId);
    },
    byMessage(connectionId: string, chatId: number, messageId: number): Card | null {
      return one(
        `SELECT c.* FROM card_messages m JOIN cards c ON c.id = m.card_id
         WHERE m.connection_id = ? AND m.tg_chat_id = ? AND m.tg_message_id = ?`,
        connectionId,
        chatId,
        messageId,
      );
    },
    open(userId: number): Card[] {
      return all(
        `SELECT * FROM cards WHERE user_id = ? AND state IN (${openList}) ORDER BY received_at`,
        userId,
      );
    },
    openInChat(userId: number, chatId: number): Card[] {
      return all(
        `SELECT * FROM cards WHERE user_id = ? AND tg_chat_id = ? AND state IN (${openList})
         ORDER BY received_at`,
        userId,
        chatId,
      );
    },
    countRecentMessages(userId: number, chatId: number, since: number): number {
      const row = db
        .prepare(
          `SELECT COALESCE(SUM(merged_count + 1), 0) AS n FROM cards
           WHERE user_id = ? AND tg_chat_id = ? AND received_at >= ?`,
        )
        .get(userId, chatId, since) as { n: number };
      return row.n;
    },

    /** Replaces the card content with a newer message and starts a new revision. */
    revise(
      id: string,
      change: {
        messageId: number;
        text: string;
        excerpt: string;
        priority: Priority;
        addMerged: number;
      },
      now: number,
    ): void {
      db.transaction(() => {
        db.prepare(
          `UPDATE cards SET tg_message_id = ?, text_enc = ?, excerpt_enc = ?, priority = ?,
             merged_count = merged_count + ?, revision = revision + 1, state = 'drafting',
             chips_enc = NULL, chips_source = NULL, failure_json = NULL, later_until = NULL,
             updated_at = ?
           WHERE id = ?`,
        ).run(
          change.messageId,
          cipher.encrypt(change.text),
          cipher.encrypt(change.excerpt),
          change.priority,
          change.addMerged,
          now,
          id,
        );
        db.prepare(
          `INSERT OR IGNORE INTO card_messages (connection_id, tg_chat_id, tg_message_id, card_id)
           SELECT connection_id, tg_chat_id, ?, id FROM cards WHERE id = ?`,
        ).run(change.messageId, id);
      })();
    },
    /** Starts a fresh plan for the same message (for example after a slot conflict). */
    redraft(id: string, now: number): void {
      db.prepare(
        `UPDATE cards SET revision = revision + 1, state = 'drafting', chips_enc = NULL,
           chips_source = NULL, failure_json = NULL, updated_at = ? WHERE id = ?`,
      ).run(now, id);
    },
    /** Applies engine output only if the card has not moved on meanwhile. */
    applyPlan(
      id: string,
      revision: number,
      plan: {
        chips: PlannedChip[];
        source: 'llm' | 'template';
        intent: Intent;
        priority: Priority;
        state: 'ready' | 'readonly';
      },
      now: number,
    ): boolean {
      const result = db
        .prepare(
          `UPDATE cards SET chips_enc = ?, chips_source = ?, intent = ?, priority = ?, state = ?,
             updated_at = ?
           WHERE id = ? AND revision = ? AND state = 'drafting'`,
        )
        .run(
          cipher.encrypt(JSON.stringify(plan.chips)),
          plan.source,
          plan.intent,
          plan.priority,
          plan.state,
          now,
          id,
          revision,
        );
      return result.changes === 1;
    },
    setChips(id: string, chips: PlannedChip[], now: number): void {
      db.prepare('UPDATE cards SET chips_enc = ?, updated_at = ? WHERE id = ?').run(
        cipher.encrypt(JSON.stringify(chips)),
        now,
        id,
      );
    },
    /** Compare-and-set; the single guard against sending twice. */
    transition(id: string, from: readonly CardState[], to: CardState, now: number): boolean {
      const marks = from.map(() => '?').join(',');
      const result = db
        .prepare(
          `UPDATE cards SET state = ?, updated_at = ?, failure_json = NULL
           WHERE id = ? AND state IN (${marks})`,
        )
        .run(to, now, id, ...from);
      return result.changes === 1;
    },
    fail(id: string, failure: Failure, now: number): void {
      db.prepare(`UPDATE cards SET state = ?, failure_json = ?, updated_at = ? WHERE id = ?`).run(
        failure.code === 'cannot_reply' ? 'readonly' : 'failed',
        JSON.stringify(failure),
        now,
        id,
      );
    },
    later(id: string, until: number, now: number): void {
      db.prepare(
        `UPDATE cards SET state = 'later', later_until = ?, updated_at = ? WHERE id = ?`,
      ).run(until, now, id);
    },
    dueLater(now: number): Card[] {
      return all(`SELECT * FROM cards WHERE state = 'later' AND later_until <= ?`, now);
    },
    stuck(states: readonly CardState[]): Card[] {
      const marks = states.map(() => '?').join(',');
      return all(`SELECT * FROM cards WHERE state IN (${marks})`, ...states);
    },

    chat(userId: number, chatId: number): ChatPrefs | null {
      const r = db
        .prepare('SELECT * FROM chat_prefs WHERE user_id = ? AND tg_chat_id = ?')
        .get(userId, chatId) as
        | {
            tg_chat_id: number;
            display_name: string | null;
            is_vip: number;
            muted_until: number | null;
          }
        | undefined;
      return r
        ? {
            chatId: r.tg_chat_id,
            name: r.display_name,
            vip: r.is_vip === 1,
            mutedUntil: r.muted_until,
          }
        : null;
    },
    chats(userId: number): ChatPrefs[] {
      const rows = db
        .prepare('SELECT * FROM chat_prefs WHERE user_id = ? ORDER BY display_name')
        .all(userId) as Array<{
        tg_chat_id: number;
        display_name: string | null;
        is_vip: number;
        muted_until: number | null;
      }>;
      return rows.map((r) => ({
        chatId: r.tg_chat_id,
        name: r.display_name,
        vip: r.is_vip === 1,
        mutedUntil: r.muted_until,
      }));
    },
    seeChat(userId: number, chatId: number, name: string): void {
      db.prepare(
        `INSERT INTO chat_prefs (user_id, tg_chat_id, display_name) VALUES (?, ?, ?)
         ON CONFLICT (user_id, tg_chat_id) DO UPDATE SET display_name = excluded.display_name`,
      ).run(userId, chatId, name);
    },
    setVip(userId: number, chatId: number, vip: boolean): boolean {
      return (
        db
          .prepare('UPDATE chat_prefs SET is_vip = ? WHERE user_id = ? AND tg_chat_id = ?')
          .run(Number(vip), userId, chatId).changes === 1
      );
    },
    mute(userId: number, chatId: number, until: number): boolean {
      return (
        db
          .prepare('UPDATE chat_prefs SET muted_until = ? WHERE user_id = ? AND tg_chat_id = ?')
          .run(until, userId, chatId).changes === 1
      );
    },

    /** Open cards that the next purge will expire. */
    stale(cutoff: number): Card[] {
      return all(`SELECT * FROM cards WHERE received_at < ? AND state IN (${openList})`, cutoff);
    },

    /** Removes message content older than the cut-off and closes stale cards (FR-PRIV-01). */
    purgeContent(cutoff: number, now: number): number {
      db.prepare(
        `UPDATE cards SET state = 'expired', updated_at = ?
         WHERE received_at < ? AND state IN (${openList})`,
      ).run(now, cutoff);
      return db
        .prepare(
          `UPDATE cards SET text_enc = NULL, excerpt_enc = NULL, chips_enc = NULL
           WHERE received_at < ?
             AND (text_enc IS NOT NULL OR excerpt_enc IS NOT NULL OR chips_enc IS NOT NULL)`,
        )
        .run(cutoff).changes;
    },
    deleteOld(cutoff: number): void {
      db.prepare('DELETE FROM cards WHERE received_at < ?').run(cutoff);
    },
  };
}

export type CardsRepo = ReturnType<typeof cardsRepo>;
