/** The bot's own private chat: /start, /setup, /status, /delete (FR-TG-10). */
import type { CallbackQuery, Message } from 'grammy/types';
import { deleteAccount, REMOVE_BOT_HINT } from '../actions/account.ts';
import type { AppContext } from '../context.ts';
import type { User } from '../db/users.ts';
import { visibleQueue } from '../views.ts';

export const BOT_COMMANDS = [
  { command: 'start', description: 'What Aside does and how to set it up' },
  { command: 'setup', description: 'Get a new setup link' },
  { command: 'status', description: 'Connections, glasses and waiting messages' },
  { command: 'delete', description: 'Delete your data' },
];

const INTRO = `Aside shows Telegram messages from chats you choose on your Even G2, with replies that know your calendar. Nothing is sent unless you tap.

It needs: the chats you select in Telegram Business, permission to reply (and optionally to mark read and delete its own messages), and calendar access to read free/busy and create events.

Message text is deleted within 24 hours. Use /delete to remove everything.`;

async function sendSetupLink(app: AppContext, user: User, chatId: number, intro: boolean) {
  const token = app.auth.createSetupToken(user.id, app.now());
  const url = `${app.config.origin}/setup?t=${token}`;
  const lead = intro ? `${INTRO}\n\n` : '';
  const expiry = 'The link works once and expires in 15 minutes.';
  // Telegram only accepts public https links on buttons.
  if (app.config.origin.startsWith('https://')) {
    await app.telegram.notify(chatId, `${lead}${expiry}`, { link: { text: 'Set up', url } });
  } else {
    await app.telegram.notify(
      chatId,
      `${lead}Open on the computer running Aside:\n${url}\n\n${expiry}`,
    );
  }
}

function statusText(app: AppContext, user: User): string {
  const connection = app.users.activeConnection(user.id);
  const telegram = !connection?.enabled
    ? 'not connected'
    : [
        'connected',
        connection.canReply ? 'can reply' : 'cannot reply',
        connection.canRead ? 'can mark read' : 'cannot mark read',
        connection.canDeleteSent ? 'can unsend' : 'cannot unsend',
      ].join(', ');
  return [
    `Telegram Business: ${telegram}`,
    `Google Calendar: ${app.calendar.connected(user.id) ? 'connected' : 'not connected'}`,
    `Glasses paired: ${app.auth.devices(user.id).length}`,
    `Messages waiting: ${visibleQueue(app, user).queue.length}`,
    `Open promises: ${app.activity.openPromises(user.id).length}`,
  ].join('\n');
}

export async function handleBotMessage(app: AppContext, m: Message): Promise<void> {
  if (m.chat.type !== 'private' || !m.from || m.from.is_bot || !m.text) return;
  const command = /^\/([a-z]+)(?:@\w+)?(?:\s|$)/i.exec(m.text)?.[1]?.toLowerCase();
  const known = app.users.byTelegramId(m.from.id);
  const register = (): User =>
    app.users.upsert(
      {
        tgUserId: m.from!.id,
        username: m.from!.username ?? null,
        displayName: [m.from!.first_name, m.from!.last_name].filter(Boolean).join(' '),
      },
      app.now(),
    );

  switch (command) {
    case 'start':
    case 'setup':
      await sendSetupLink(app, register(), m.chat.id, command === 'start');
      return;
    case 'status':
      await app.telegram.notify(
        m.chat.id,
        known ? statusText(app, known) : 'Nothing is set up yet. Send /setup.',
      );
      return;
    case 'delete':
      if (!known) {
        await app.telegram.notify(m.chat.id, 'There is no data stored for you.');
        return;
      }
      await app.telegram.notify(
        m.chat.id,
        'Delete everything Aside stores about you? This revokes calendar access and unpairs your glasses.',
        {
          choices: [
            { text: 'Delete my data', data: 'delete:yes' },
            { text: 'Cancel', data: 'delete:no' },
          ],
        },
      );
      return;
    default:
      await app.telegram.notify(m.chat.id, 'Commands: /setup, /status, /delete');
  }
}

export async function handleBotCallback(app: AppContext, query: CallbackQuery): Promise<void> {
  const chatId = query.message?.chat.id;
  await app.telegram.answerCallback(query.id);
  // Only the person who owns the data can confirm, from their own chat with the bot.
  if (chatId === undefined || chatId !== query.from.id) return;
  if (query.data === 'delete:no') {
    await app.telegram.notify(chatId, 'Nothing was deleted.');
    return;
  }
  if (query.data !== 'delete:yes') return;
  const user = app.users.byTelegramId(query.from.id);
  if (!user) {
    await app.telegram.notify(chatId, 'There is no data stored for you.');
    return;
  }
  const revoked = await deleteAccount(app, user);
  const google = revoked
    ? ''
    : ' Google did not confirm revocation: remove Aside at myaccount.google.com/permissions.';
  await app.telegram.notify(chatId, `Your data is deleted.${google} ${REMOVE_BOT_HINT}`);
}
