/**
 * Update processing for webhook and polling (FR-TG-01..06). Does only fast,
 * durable work before returning; drafting and notices run in the background.
 */
import type { Message, Update } from 'grammy/types';
import type { AppContext } from '../context.ts';
import type { Connection, User } from '../db/users.ts';
import {
  ingestDeletion,
  ingestEdit,
  ingestMessage,
  ingestOwnerReply,
  type IncomingMessage,
} from '../engine/ingest.ts';
import { describeError } from '../log.ts';
import { publishStatus } from '../views.ts';
import { handleBotCallback, handleBotMessage } from './notices.ts';
import { toConnectionInfo, type ConnectionInfo } from './port.ts';

export const ALLOWED_UPDATES = [
  'message',
  'callback_query',
  'business_connection',
  'business_message',
  'edited_business_message',
  'deleted_business_messages',
] as const;

/** Placeholder text for messages that carry no words (FR-TG-03). */
export function messageText(m: Message): { text: string; sticker: boolean } {
  if (m.text) return { text: m.text, sticker: false };
  if (m.caption) return { text: m.caption, sticker: false };
  if (m.voice || m.video_note) return { text: '[voice message]', sticker: false };
  if (m.sticker) return { text: '[sticker]', sticker: true };
  if (m.photo) return { text: '[photo]', sticker: false };
  if (m.document || m.video || m.audio || m.animation) return { text: '[file]', sticker: false };
  if (m.location || m.venue) return { text: '[location]', sticker: false };
  if (m.contact) return { text: '[contact]', sticker: false };
  return { text: '[unsupported message]', sticker: false };
}

function toIncoming(m: Message): IncomingMessage {
  const sender = m.from;
  const name = [sender?.first_name, sender?.last_name].filter(Boolean).join(' ');
  return {
    chatId: m.chat.id,
    messageId: m.message_id,
    senderName: name || sender?.username || 'Contact',
    senderHandle: sender?.username ?? null,
    ...messageText(m),
    sentAt: m.date * 1000,
  };
}

function storeConnection(app: AppContext, info: ConnectionInfo): Connection {
  const user = app.users.upsert(
    { tgUserId: info.tgUserId, username: info.username, displayName: info.name },
    app.now(),
  );
  const connection: Connection = {
    id: info.id,
    userId: user.id,
    userChatId: info.userChatId,
    enabled: info.enabled,
    canReply: info.canReply,
    canRead: info.canRead,
    canDeleteSent: info.canDeleteSent,
  };
  app.users.saveConnection(connection, app.now());
  return connection;
}

/** Looks the connection up with Telegram when this server has not seen it yet. */
async function resolve(
  app: AppContext,
  connectionId: string,
): Promise<{ user: User; connection: Connection } | null> {
  let connection = app.users.connection(connectionId);
  if (!connection) {
    connection = storeConnection(app, await app.telegram.getConnection(connectionId));
    app.tasks.run('status', () => publishStatus(app, connection!.userId));
  }
  const user = app.users.get(connection.userId);
  return user ? { user, connection } : null;
}

function onConnection(app: AppContext, info: ConnectionInfo): void {
  const before = app.users.connection(info.id);
  const connection = storeConnection(app, info);
  app.log.info(
    {
      userId: connection.userId,
      enabled: info.enabled,
      canReply: info.canReply,
      canRead: info.canRead,
      canDeleteSent: info.canDeleteSent,
    },
    'business connection',
  );
  app.tasks.run('status', () => publishStatus(app, connection.userId));
  const changed = !before || before.enabled !== info.enabled || before.canReply !== info.canReply;
  if (!changed) return;
  const note = !info.enabled
    ? 'Aside disconnected. No messages will reach your glasses.'
    : info.canReply
      ? 'Aside connected. Replies are only sent when you tap. Send /setup to finish.'
      : 'Aside is connected but cannot reply. Allow "Reply to messages" in Telegram Business > Chatbots.';
  app.tasks.run('notice', () => app.telegram.notify(info.userChatId, note));
}

async function onBusinessMessage(app: AppContext, m: Message, edited: boolean): Promise<void> {
  if (!m.business_connection_id || m.chat.type !== 'private' || !m.from) return;
  const found = await resolve(app, m.business_connection_id);
  if (!found || !found.connection.enabled) return;
  const { user, connection } = found;

  if (m.from.id === user.tgUserId) {
    // Echoes of our own sends and automated messages are not the owner answering.
    const automated = m.sender_business_bot !== undefined || m.is_from_offline === true;
    const ours = app.activity.wasSentByAside(connection.id, m.chat.id, m.message_id);
    if (!edited && !automated && !ours) ingestOwnerReply(app, user, m.chat.id, m.date * 1000);
    return;
  }
  if (m.from.is_bot) return;
  if (edited) ingestEdit(app, user, connection, toIncoming(m));
  else ingestMessage(app, user, connection, toIncoming(m));
}

export async function processUpdate(app: AppContext, update: Update): Promise<void> {
  if (app.activity.updateSeen(update.update_id)) return;

  if (update.business_connection) {
    onConnection(app, toConnectionInfo(update.business_connection));
  } else if (update.business_message) {
    await onBusinessMessage(app, update.business_message, false);
  } else if (update.edited_business_message) {
    await onBusinessMessage(app, update.edited_business_message, true);
  } else if (update.deleted_business_messages) {
    const d = update.deleted_business_messages;
    const found = await resolve(app, d.business_connection_id);
    if (found) ingestDeletion(app, found.user, found.connection, d.chat.id, d.message_ids);
  } else if (update.message) {
    const message = update.message;
    app.tasks.run('command', () => handleBotMessage(app, message));
  } else if (update.callback_query) {
    const query = update.callback_query;
    app.tasks.run('callback', async () => {
      try {
        await handleBotCallback(app, query);
      } catch (error) {
        app.log.warn({ err: describeError(error) }, 'callback failed');
      }
    });
  }
  // Marked only after success, so a failed update is delivered again.
  app.activity.markUpdate(update.update_id, app.now());
}
