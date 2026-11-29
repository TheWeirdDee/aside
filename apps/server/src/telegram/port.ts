/** The Bot API calls Aside makes (PRD 15.1), with honest failure classification. */
import { Api, GrammyError } from 'grammy';
import type { BusinessConnection } from 'grammy/types';

export interface ConnectionInfo {
  id: string;
  tgUserId: number;
  username: string | null;
  name: string;
  userChatId: number;
  enabled: boolean;
  canReply: boolean;
  canRead: boolean;
  canDeleteSent: boolean;
}

export interface NoticeButtons {
  link?: { text: string; url: string };
  /** A button that copies a value, for addresses Telegram will not link. */
  copy?: { text: string; value: string };
  choices?: Array<{ text: string; data: string }>;
}

export interface TelegramPort {
  /** Sends as the connected account owner and returns the message id. */
  send(message: {
    connectionId: string;
    chatId: number;
    text: string;
    replyTo: number | null;
  }): Promise<number>;
  markRead(connectionId: string, chatId: number, messageId: number): Promise<void>;
  deleteSent(connectionId: string, messageIds: number[]): Promise<void>;
  getConnection(connectionId: string): Promise<ConnectionInfo>;
  /** A message from the bot itself in the owner's chat with the bot. */
  notify(chatId: number, text: string, buttons?: NoticeButtons): Promise<void>;
  answerCallback(callbackId: string, text?: string): Promise<void>;
}

export type TelegramFailure =
  /** Telegram answered with an error: nothing was delivered. */
  | 'rejected'
  | 'rate_limited'
  /** No definitive answer: the message may or may not have been delivered. */
  | 'unknown_outcome';

export class TelegramError extends Error {
  readonly kind: TelegramFailure;
  readonly cannotReply: boolean;
  readonly retryAfter: number | null;

  constructor(
    kind: TelegramFailure,
    description: string,
    options: { cannotReply?: boolean; retryAfter?: number | null } = {},
  ) {
    super(description);
    this.name = 'TelegramError';
    this.kind = kind;
    this.cannotReply = options.cannotReply ?? false;
    this.retryAfter = options.retryAfter ?? null;
  }
}

const CANNOT_REPLY =
  /BUSINESS_PEER_(USAGE_MISSING|INVALID)|BUSINESS_CONNECTION_(INVALID|NOT_ALLOWED)|business connection not found|not enough rights|bot was blocked|chat not found|peer_id_invalid|chat (is )?not active|CHAT_WRITE_FORBIDDEN|USER_IS_BLOCKED/i;

export function classifyTelegramError(error: unknown): TelegramError {
  if (error instanceof TelegramError) return error;
  if (error instanceof GrammyError) {
    if (error.error_code === 429) {
      return new TelegramError('rate_limited', error.description, {
        retryAfter: error.parameters.retry_after ?? null,
      });
    }
    if (error.error_code >= 500) return new TelegramError('unknown_outcome', error.description);
    return new TelegramError('rejected', error.description, {
      cannotReply: error.error_code === 403 || CANNOT_REPLY.test(error.description),
    });
  }
  // Network failure or timeout. The underlying message may contain the bot token.
  return new TelegramError('unknown_outcome', 'no response from Telegram');
}

export function toConnectionInfo(c: BusinessConnection): ConnectionInfo {
  // Bot API names the delete right can_delete_sent_messages; some typings use
  // can_delete_outgoing_messages. Accept either.
  const rights = (c.rights ?? {}) as Record<string, unknown>;
  return {
    id: c.id,
    tgUserId: c.user.id,
    username: c.user.username ?? null,
    name: [c.user.first_name, c.user.last_name].filter(Boolean).join(' '),
    userChatId: c.user_chat_id,
    enabled: c.is_enabled,
    canReply: rights.can_reply === true,
    canRead: rights.can_read_messages === true,
    canDeleteSent:
      rights.can_delete_sent_messages === true || rights.can_delete_outgoing_messages === true,
  };
}

const SEND_TIMEOUT_SECONDS = 10;

export function createApi(token: string, timeoutSeconds = SEND_TIMEOUT_SECONDS): Api {
  return new Api(token, { timeoutSeconds });
}

export function createTelegram(api: Api): TelegramPort {
  const guard = async <T>(call: () => Promise<T>): Promise<T> => {
    try {
      return await call();
    } catch (error) {
      throw classifyTelegramError(error);
    }
  };
  return {
    send: ({ connectionId, chatId, text, replyTo }) =>
      guard(async () => {
        const sent = await api.sendMessage(chatId, text, {
          business_connection_id: connectionId,
          ...(replyTo === null
            ? {}
            : { reply_parameters: { message_id: replyTo, allow_sending_without_reply: true } }),
          link_preview_options: { is_disabled: false },
        });
        return sent.message_id;
      }),
    markRead: (connectionId, chatId, messageId) =>
      guard(async () => {
        await api.readBusinessMessage(connectionId, chatId, messageId);
      }),
    deleteSent: (connectionId, messageIds) =>
      guard(async () => {
        await api.deleteBusinessMessages(connectionId, messageIds);
      }),
    getConnection: (connectionId) =>
      guard(async () => toConnectionInfo(await api.getBusinessConnection(connectionId))),
    notify: (chatId, text, buttons) =>
      guard(async () => {
        const row = buttons?.link
          ? [{ text: buttons.link.text, url: buttons.link.url }]
          : buttons?.copy
            ? [{ text: buttons.copy.text, copy_text: { text: buttons.copy.value } }]
            : buttons?.choices?.map((c) => ({ text: c.text, callback_data: c.data }));
        await api.sendMessage(chatId, text, {
          ...(row ? { reply_markup: { inline_keyboard: [row] } } : {}),
          // A preview fetch would spend the single-use setup link.
          link_preview_options: { is_disabled: true },
        });
      }),
    answerCallback: (callbackId, text) =>
      guard(async () => {
        await api.answerCallbackQuery(callbackId, text ? { text } : {});
      }),
  };
}
