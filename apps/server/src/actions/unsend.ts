/** FR-TG-09: withdraw the last reply and whatever that tap created. */
import type { ActResult } from '@aside/shared';
import type { AppContext } from '../context.ts';
import type { User } from '../db/users.ts';
import { describeError } from '../log.ts';
import { publishStatus, UNSEND_WINDOW } from '../views.ts';
import { closePromise } from './promise.ts';

const failure = (code: NonNullable<ActResult['code']>, title: string, line: string): ActResult => ({
  ok: false,
  kind: 'dismiss',
  code,
  title,
  lines: [line],
});

const running = new Set<number>();

export async function unsendLast(app: AppContext, user: User): Promise<ActResult> {
  const last = app.activity.lastSent(user.id, app.now() - UNSEND_WINDOW);
  if (!last || running.has(user.id)) {
    return failure('conflict', 'TOO LATE', 'Nothing recent enough to unsend.');
  }
  const connection = app.users.connection(last.connectionId);
  if (!connection?.enabled) {
    return failure('telegram_disconnected', 'NOT UNSENT', 'Telegram is off.');
  }
  if (!connection.canDeleteSent) {
    return failure('cannot_reply', 'NOT UNSENT', 'Delete permission is off in Telegram.');
  }
  running.add(user.id);
  try {
    try {
      await app.telegram.deleteSent(connection.id, last.messageIds);
    } catch (error) {
      app.log.warn({ err: describeError(error) }, 'unsend failed');
      return failure('upstream_error', 'NOT UNSENT', 'Telegram did not delete the message.');
    }
    const lines = ['Message deleted'];
    app.activity.deleteSent(last.id);
    if (last.eventId) {
      try {
        await app.calendar.deleteEvent(user.id, last.eventId);
        lines.push('Calendar event removed');
      } catch (error) {
        app.log.error({ err: describeError(error) }, 'event not removed after unsend');
        lines.push('Remove the event in Calendar');
      }
    }
    if (last.promiseId) {
      const promise = app.activity.promise(user.id, last.promiseId);
      if (promise?.status === 'open') {
        await closePromise(app, promise, 'cancelled');
        lines.push('Promise cancelled');
      }
    }
    await publishStatus(app, user.id);
    return { ok: true, kind: 'dismiss', title: 'UNSENT', lines };
  } finally {
    running.delete(user.id);
  }
}
