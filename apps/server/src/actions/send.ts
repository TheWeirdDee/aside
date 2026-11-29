/**
 * The only path that sends a message as the user (P1). Callers are tap handlers.
 */
import type { AppContext } from '../context.ts';
import type { Connection } from '../db/users.ts';
import type { Failure } from '../domain.ts';
import { describeError } from '../log.ts';
import { classifyTelegramError, type TelegramError } from '../telegram/port.ts';

const MAX_RETRY_AFTER_SECONDS = 3;

export type SendOutcome = { ok: true; messageId: number } | { ok: false; error: TelegramError };

/**
 * One attempt. The sole retry is after a short 429, where Telegram has stated the
 * message was not accepted. An unknown outcome is never retried.
 */
export async function sendAsOwner(
  app: AppContext,
  message: { connectionId: string; chatId: number; text: string; replyTo: number | null },
): Promise<SendOutcome> {
  for (let attempt = 0; ; attempt += 1) {
    try {
      return { ok: true, messageId: await app.telegram.send(message) };
    } catch (raw) {
      const error = classifyTelegramError(raw);
      const wait = error.retryAfter;
      if (
        attempt === 0 &&
        error.kind === 'rate_limited' &&
        wait !== null &&
        wait <= MAX_RETRY_AFTER_SECONDS
      ) {
        await new Promise((resolve) => setTimeout(resolve, wait * 1000));
        continue;
      }
      app.log.warn({ kind: error.kind, err: describeError(error) }, 'send failed');
      return { ok: false, error };
    }
  }
}

export function toFailure(error: TelegramError, chipId: string): Failure {
  if (error.kind === 'unknown_outcome') {
    return {
      code: 'unknown_outcome',
      reason: 'No answer from Telegram. Check the chat before sending again.',
      retryChipId: null,
    };
  }
  if (error.cannotReply) {
    return {
      code: 'cannot_reply',
      reason: 'Telegram does not allow a reply in this chat.',
      retryChipId: null,
    };
  }
  return {
    code: 'upstream_error',
    reason:
      error.kind === 'rate_limited'
        ? 'Telegram is busy. Nothing was sent.'
        : 'Telegram rejected the message. Nothing was sent.',
    retryChipId: chipId,
  };
}

/** Marks the chat read when that separate right was granted (FR-TG-08). */
export async function markRead(
  app: AppContext,
  connection: Connection,
  chatId: number,
  messageId: number,
): Promise<boolean> {
  if (!connection.canRead) return false;
  try {
    await app.telegram.markRead(connection.id, chatId, messageId);
    return true;
  } catch (error) {
    app.log.warn({ err: describeError(error) }, 'mark read failed');
    return false;
  }
}
