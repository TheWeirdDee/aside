/** Turning incoming and outgoing Telegram events into card changes (FR-TG-03..06). */
import type { AppContext } from '../context.ts';
import { newId } from '../crypto.ts';
import type { Connection, User } from '../db/users.ts';
import { DAY, MINUTE, type CardState } from '../domain.ts';
import { completePromisesForChat } from '../actions/promise.ts';
import { publishCard, publishStatus } from '../views.ts';
import { runEngine } from './pipeline.ts';
import { initialPriority } from './triage.ts';

const MERGE_WINDOW = MINUTE;
const MERGE_AFTER = 3;
const MAX_TEXT = 2_000;
const KEPT_LINES = 3;

export interface IncomingMessage {
  chatId: number;
  messageId: number;
  senderName: string;
  senderHandle: string | null;
  /** Message text, caption or a placeholder such as [voice message]. */
  text: string;
  sticker: boolean;
  sentAt: number;
}

/** States whose content may still be replaced by a newer message. */
const REPLACEABLE: readonly CardState[] = ['drafting', 'ready', 'later', 'failed', 'readonly'];

function draft(app: AppContext, userId: number, cardId: string): void {
  publishCard(app, userId, cardId);
  app.tasks.run('engine', () => runEngine(app, userId, cardId));
  app.tasks.run('status', () => publishStatus(app, userId));
}

export function ingestMessage(
  app: AppContext,
  user: User,
  connection: Connection,
  message: IncomingMessage,
): void {
  const now = app.now();
  // Outside Telegram's 24 hour reply window there is nothing to act on.
  if (message.sentAt < now - DAY) return;
  if (app.cards.byMessage(connection.id, message.chatId, message.messageId)) return;

  app.cards.seeChat(user.id, message.chatId, message.senderName);
  const chat = app.cards.chat(user.id, message.chatId);
  if (chat?.mutedUntil && chat.mutedUntil > now) return;

  const text = message.text.slice(0, MAX_TEXT).replace(/\s*\n\s*/g, ' ');
  const priority = initialPriority({
    text,
    vip: chat?.vip ?? false,
    sticker: message.sticker,
  });

  // FR-TRI-03: a burst of messages becomes one card about the latest.
  const recent = app.cards.countRecentMessages(user.id, message.chatId, now - MERGE_WINDOW);
  const candidates = app.cards
    .openInChat(user.id, message.chatId)
    .filter((c) => c.connectionId === connection.id && REPLACEABLE.includes(c.state));
  const target = candidates.at(-1);
  if (recent >= MERGE_AFTER && target) {
    const older = candidates.slice(0, -1);
    const absorbed = older.reduce((sum, c) => sum + c.mergedCount + 1, 0);
    for (const card of older) {
      if (app.cards.transition(card.id, REPLACEABLE, 'dismissed', now)) {
        publishCard(app, user.id, card.id);
      }
    }
    const history = (target.text ?? '').split('\n').filter(Boolean);
    app.cards.revise(
      target.id,
      {
        messageId: message.messageId,
        text: [...history, text].slice(-KEPT_LINES).join('\n'),
        excerpt: text,
        priority,
        addMerged: 1 + absorbed,
      },
      now,
    );
    draft(app, user.id, target.id);
    return;
  }

  const id = newId('crd');
  app.cards.insert(
    {
      id,
      userId: user.id,
      connectionId: connection.id,
      chatId: message.chatId,
      messageId: message.messageId,
      senderName: message.senderName,
      senderHandle: message.senderHandle,
      text,
      excerpt: text,
      priority,
      receivedAt: now,
    },
    now,
  );
  app.log.info({ cardId: id, ageMs: now - message.sentAt }, 'ingest');
  draft(app, user.id, id);
}

export function ingestEdit(
  app: AppContext,
  user: User,
  connection: Connection,
  message: IncomingMessage,
): void {
  const card = app.cards.byMessage(connection.id, message.chatId, message.messageId);
  if (!card || card.userId !== user.id) return;
  if (card.messageId !== message.messageId || !REPLACEABLE.includes(card.state)) return;
  const text = message.text.slice(0, MAX_TEXT).replace(/\s*\n\s*/g, ' ');
  if (text === card.excerpt) return;
  const history = (card.text ?? '').split('\n').slice(0, -1);
  app.cards.revise(
    card.id,
    {
      messageId: message.messageId,
      text: [...history, text].join('\n'),
      excerpt: text,
      priority: card.priority,
      addMerged: 0,
    },
    app.now(),
  );
  draft(app, user.id, card.id);
}

export function ingestDeletion(
  app: AppContext,
  user: User,
  connection: Connection,
  chatId: number,
  messageIds: number[],
): void {
  for (const messageId of messageIds) {
    const card = app.cards.byMessage(connection.id, chatId, messageId);
    if (!card || card.userId !== user.id) continue;
    if (card.messageId !== messageId) continue;
    if (app.cards.transition(card.id, REPLACEABLE, 'dismissed', app.now())) {
      publishCard(app, user.id, card.id);
    }
  }
  app.tasks.run('status', () => publishStatus(app, user.id));
}

/** FR-TG-04: the owner replied from their phone. */
export function ingestOwnerReply(
  app: AppContext,
  user: User,
  chatId: number,
  sentAt: number,
): void {
  for (const card of app.cards.openInChat(user.id, chatId)) {
    if (app.cards.transition(card.id, REPLACEABLE, 'answered_elsewhere', app.now())) {
      publishCard(app, user.id, card.id);
    }
  }
  app.tasks.run('promises', async () => {
    await completePromisesForChat(app, user, chatId, sentAt);
    await publishStatus(app, user.id);
  });
}
