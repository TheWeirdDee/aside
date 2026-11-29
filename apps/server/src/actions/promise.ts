/** Promises and their calendar reminders (FR-PROM-01..06). */
import type { ActResult, ChipKind } from '@aside/shared';
import type { AppContext } from '../context.ts';
import { newId } from '../crypto.ts';
import type { PromiseRecord } from '../db/activity.ts';
import type { User } from '../db/users.ts';
import { MINUTE } from '../domain.ts';
import { firstName } from '../engine/render.ts';
import { describeError } from '../log.ts';
import { formatDue, publishStatus } from '../views.ts';
import { markRead, sendAsOwner, toFailure } from './send.ts';

const SNOOZE = 15 * MINUTE;

const PROMISE_TEXT = {
  p_call: 'Free now - want to jump on a call?',
  p_snooze: 'Need 15 more minutes, sorry.',
} as const;

export interface PromiseRequest {
  cardId: string | null;
  chatId: number;
  connectionId: string;
  counterpart: string;
  dueAt: number;
  /** The reply the user sent, shown back on the promise card. */
  said: string;
  reminder: boolean;
  tz: string;
}

/**
 * One open promise per chat: a second promise moves the first. The reminder is
 * best effort; the result says whether the calendar actually has it.
 */
export async function savePromise(
  app: AppContext,
  userId: number,
  r: PromiseRequest,
): Promise<{ promiseId: string; reminderSaved: boolean }> {
  const existing = app.activity.openPromise(userId, r.chatId);
  let eventId = existing?.eventId ?? null;
  let reminderSaved = false;
  if (r.reminder && app.calendar.connected(userId)) {
    try {
      if (eventId) await app.calendar.moveReminder(userId, eventId, r.dueAt, r.tz);
      else {
        eventId = await app.calendar.createReminder(userId, {
          counterpart: r.counterpart,
          dueAt: r.dueAt,
          tz: r.tz,
        });
      }
      reminderSaved = true;
    } catch (error) {
      app.log.warn({ err: describeError(error) }, 'reminder not saved');
    }
  }
  // Re-read: the calendar calls above yield, and another promise may have landed.
  const latest = app.activity.openPromise(userId, r.chatId);
  if (latest) {
    app.activity.reschedulePromise(
      latest.id,
      { dueAt: r.dueAt, summary: r.said, eventId: eventId ?? latest.eventId },
      app.now(),
    );
    return { promiseId: latest.id, reminderSaved };
  }
  const id = newId('prm');
  app.activity.insertPromise({
    id,
    userId,
    cardId: r.cardId,
    chatId: r.chatId,
    connectionId: r.connectionId,
    counterpart: r.counterpart,
    summary: r.said,
    dueAt: r.dueAt,
    eventId,
    createdAt: app.now(),
  });
  return { promiseId: id, reminderSaved };
}

export async function closePromise(
  app: AppContext,
  promise: PromiseRecord,
  status: 'done' | 'cancelled',
): Promise<void> {
  app.activity.closePromise(promise.id, status, app.now());
  app.bus.publish(promise.userId, 'promise.remove', { id: promise.id });
  // A reminder that has not fired yet is no longer wanted.
  if (promise.eventId && promise.dueAt > app.now()) {
    try {
      await app.calendar.deleteEvent(promise.userId, promise.eventId);
    } catch (error) {
      app.log.warn({ err: describeError(error) }, 'reminder not removed');
    }
  }
}

/** FR-PROM-06: any later message from the owner keeps the promise. */
export async function completePromisesForChat(
  app: AppContext,
  user: User,
  chatId: number,
  sentAt: number,
): Promise<void> {
  const open = app.activity.openPromise(user.id, chatId);
  // Telegram timestamps have one-second precision.
  if (open && sentAt + 999 >= open.createdAt) await closePromise(app, open, 'done');
}

const busy = new Set<string>();

export class NotFound extends Error {}

export async function actOnPromise(
  app: AppContext,
  user: User,
  promiseId: string,
  chipId: string,
  clientActionId: string,
): Promise<ActResult> {
  const promise = app.activity.promise(user.id, promiseId);
  if (!promise) throw new NotFound('promise');
  const kinds: Record<string, ChipKind> = {
    p_call: 'promise_call_now',
    p_snooze: 'promise_snooze',
    p_done: 'promise_done',
  };
  const kind = kinds[chipId];
  if (!kind) throw new NotFound('chip');

  const started = app.activity.beginAction({
    id: newId('act'),
    userId: user.id,
    cardId: null,
    clientActionId,
    action: 'promise',
    chipKind: kind,
    chipIndex: Object.keys(kinds).indexOf(chipId),
    chipsSource: null,
    timings: { tap: app.now() },
    now: app.now(),
  });
  const pending: ActResult = {
    ok: false,
    kind,
    code: 'in_progress',
    title: 'STILL SENDING',
    lines: [],
  };
  if (!started.fresh) return started.result ?? pending;

  const finish = (result: ActResult, tgSent?: number): ActResult => {
    app.activity.finishAction(user.id, clientActionId, result, {
      ...(tgSent === undefined ? {} : { tgSent }),
      done: app.now(),
    });
    app.tasks.run('status', () => publishStatus(app, user.id));
    return result;
  };
  const fail = (code: NonNullable<ActResult['code']>, title: string, line: string): ActResult =>
    finish({ ok: false, kind, code, title, lines: [line] });

  if (promise.status !== 'open' || busy.has(promise.id)) {
    return fail('conflict', 'ALREADY HANDLED', 'This promise is no longer open.');
  }
  busy.add(promise.id);
  try {
    const name = firstName(promise.counterpart, null);
    if (chipId === 'p_done') {
      await closePromise(app, promise, 'done');
      return finish({ ok: true, kind, title: 'PROMISE DONE', lines: [`Nothing sent to ${name}`] });
    }
    const connection = app.users.connection(promise.connectionId);
    if (!connection?.enabled) {
      return fail('telegram_disconnected', 'NOT SENT', 'Telegram is off. Reconnect on phone.');
    }
    if (!connection.canReply) {
      return fail('cannot_reply', 'NOT SENT', 'Reply permission is off in Telegram.');
    }
    const text = PROMISE_TEXT[chipId as keyof typeof PROMISE_TEXT];
    const sent = await sendAsOwner(app, {
      connectionId: connection.id,
      chatId: promise.chatId,
      text,
      replyTo: null,
    });
    if (!sent.ok) {
      const failure = toFailure(sent.error, chipId);
      return fail(
        failure.code,
        failure.code === 'unknown_outcome' ? 'CHECK TELEGRAM' : 'NOT SENT',
        failure.reason,
      );
    }
    const tgSent = app.now();
    app.activity.recordSent({
      id: newId('snt'),
      userId: user.id,
      cardId: null,
      connectionId: connection.id,
      chatId: promise.chatId,
      messageIds: [sent.messageId],
      eventId: null,
      promiseId: null,
      sentAt: tgSent,
    });
    const card = promise.cardId ? app.cards.get(user.id, promise.cardId) : null;
    if (card) await markRead(app, connection, promise.chatId, card.messageId);

    if (chipId === 'p_call') {
      await closePromise(app, promise, 'done');
      return finish({ ok: true, kind, title: `SENT to ${name}`, lines: ['Promise kept'] }, tgSent);
    }
    const dueAt = Math.max(promise.dueAt, app.now()) + SNOOZE;
    const tz = app.users.google(user.id)?.calendarTz ?? user.prefs.browserTz ?? 'UTC';
    let moved = false;
    if (promise.eventId) {
      try {
        await app.calendar.moveReminder(user.id, promise.eventId, dueAt, tz);
        moved = true;
      } catch (error) {
        app.log.warn({ err: describeError(error) }, 'reminder not moved');
      }
    }
    app.activity.reschedulePromise(
      promise.id,
      { dueAt, summary: text, eventId: promise.eventId },
      app.now(),
    );
    app.bus.publish(user.id, 'promise.remove', { id: promise.id });
    return finish(
      {
        ok: true,
        kind,
        title: `SENT to ${name}`,
        lines: [
          `Promise moved to ${formatDue(app, user, dueAt)}`,
          ...(promise.eventId && !moved ? ['Calendar reminder not moved'] : []),
        ],
      },
      tgSent,
    );
  } finally {
    busy.delete(promise.id);
  }
}
