/** Contextual-menu actions: mark read, mute, VIP, meeting mode (PRD 9.7). */
import type { AppContext } from '../context.ts';
import type { User } from '../db/users.ts';
import { MINUTE } from '../domain.ts';
import { publishCard, publishStatus } from '../views.ts';
import { NotFound } from './promise.ts';
import { markRead } from './send.ts';

const DISMISSABLE = ['drafting', 'ready', 'later', 'failed', 'readonly'] as const;

export async function markCardRead(app: AppContext, user: User, cardId: string): Promise<void> {
  const card = app.cards.get(user.id, cardId);
  if (!card) throw new NotFound('card');
  const connection = app.users.connection(card.connectionId);
  if (connection) await markRead(app, connection, card.chatId, card.messageId);
  app.cards.transition(card.id, DISMISSABLE, 'dismissed', app.now());
  publishCard(app, user.id, card.id);
  await publishStatus(app, user.id);
}

export async function muteChat(
  app: AppContext,
  user: User,
  chatId: number,
  minutes: number,
): Promise<void> {
  if (!app.cards.mute(user.id, chatId, app.now() + minutes * MINUTE)) throw new NotFound('chat');
  for (const card of app.cards.openInChat(user.id, chatId)) {
    if (app.cards.transition(card.id, DISMISSABLE, 'dismissed', app.now())) {
      publishCard(app, user.id, card.id);
    }
  }
  await publishStatus(app, user.id);
}

export async function setVip(
  app: AppContext,
  user: User,
  chatId: number,
  vip: boolean,
): Promise<void> {
  if (!app.cards.setVip(user.id, chatId, vip)) throw new NotFound('chat');
  for (const card of app.cards.openInChat(user.id, chatId)) publishCard(app, user.id, card.id);
}

/** Re-publishes every open card, for changes that affect which cards are held. */
export function republishQueue(app: AppContext, userId: number): void {
  for (const card of app.cards.open(userId)) {
    if (card.state !== 'later') publishCard(app, userId, card.id);
  }
}

export async function setMeetingMode(
  app: AppContext,
  user: User,
  on: boolean,
  minutes: number,
): Promise<void> {
  const until = app.now() + minutes * MINUTE;
  app.users.setForced(user.id, on ? until : null, on ? null : until);
  republishQueue(app, user.id);
  await publishStatus(app, user.id);
}
