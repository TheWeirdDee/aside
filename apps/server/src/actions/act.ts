/**
 * What a tap on a card does (FR-ACT-01..05). Idempotent per client action id; a
 * compare-and-set on the card is the guard against sending twice.
 */
import type { ActResult, ChipKind } from '@aside/shared';
import { userTimeZone, type AppContext } from '../context.ts';
import { newId } from '../crypto.ts';
import type { ActionTimings } from '../db/activity.ts';
import type { Card } from '../db/cards.ts';
import type { Connection, User } from '../db/users.ts';
import { DAY, MINUTE, type PlannedChip } from '../domain.ts';
import { formatClock, formatTime } from '../engine/format.ts';
import { runEngine } from '../engine/pipeline.ts';
import { firstName } from '../engine/render.ts';
import { describeError } from '../log.ts';
import { inMeeting, publishCard, publishStatus, readCalendar, timeStyle } from '../views.ts';
import { bookMeeting, followUpWithLink } from './book.ts';
import { NotFound, savePromise } from './promise.ts';
import { markRead, sendAsOwner, toFailure } from './send.ts';

const LATER_OUTSIDE_MEETING = 30 * MINUTE;

interface Outcome {
  result: ActResult;
  timings?: ActionTimings;
}

type Failed = NonNullable<ActResult['code']>;

const failed = (kind: ChipKind, code: Failed, title: string, ...lines: string[]): Outcome => ({
  result: { ok: false, kind, code, title, lines },
});

function resolveChip(
  card: Card,
  chipId: string,
): { kind: ChipKind; chip: PlannedChip | null } | null {
  if (chipId === 'later') return { kind: 'later', chip: null };
  if (chipId === 'dismiss') return { kind: 'dismiss', chip: null };
  if (chipId === 'open') return { kind: 'open_telegram', chip: null };
  const id = chipId === 'retry' ? card.failure?.retryChipId : chipId;
  const chip = card.chips.find((c) => c.id === id);
  return chip ? { kind: chip.kind, chip } : null;
}

/** Re-plans a card whose facts are no longer true. */
function replan(app: AppContext, user: User, card: Card): void {
  // The cached calendar is what produced the stale plan.
  app.calendar.invalidate(user.id);
  app.cards.redraft(card.id, app.now());
  publishCard(app, user.id, card.id);
  app.tasks.run('engine', () => runEngine(app, user.id, card.id));
}

function release(app: AppContext, user: User, card: Card): void {
  app.cards.transition(card.id, ['sending'], 'ready', app.now());
  publishCard(app, user.id, card.id);
}

/** Code re-checks every fact a reply states at the moment of the tap (P2). */
async function staleness(
  app: AppContext,
  user: User,
  chip: PlannedChip,
  tz: string,
): Promise<'slot_taken' | 'times_changed' | null> {
  const now = app.now();
  const effect = chip.effect;
  switch (effect.type) {
    case 'book':
      return (await app.calendar.isStillFree(user, effect.start, effect.end, tz))
        ? null
        : 'slot_taken';
    case 'offer':
      for (const start of effect.times) {
        const end = start + effect.durationMins * MINUTE;
        if (!(await app.calendar.isStillFree(user, start, end, tz))) return 'times_changed';
      }
      return null;
    case 'promise':
      return effect.dueAt > now + 30_000 ? null : 'times_changed';
    case 'status': {
      const calendar = await readCalendar(app, user);
      if (!calendar) return 'times_changed';
      const current = calendar.current && calendar.current.end > now ? calendar.current.end : null;
      return current === effect.busyUntil ? null : 'times_changed';
    }
    case 'none':
      return null;
  }
}

async function deliver(
  app: AppContext,
  user: User,
  card: Card,
  chip: PlannedChip,
  connection: Connection,
  clientActionId: string,
): Promise<Outcome> {
  const name = firstName(card.senderName, card.senderHandle);
  const calendar = app.calendar.connected(user.id) ? await readCalendar(app, user) : null;
  const tz = calendar?.tz ?? userTimeZone(app, user);
  const style = timeStyle(app, user, tz);

  try {
    const stale = await staleness(app, user, chip, tz);
    if (stale) {
      replan(app, user, card);
      return failed(
        chip.kind,
        'conflict',
        stale === 'slot_taken' ? 'That slot just got booked' : 'Times have changed',
        'Nothing was sent. New replies coming.',
      );
    }
  } catch (error) {
    app.log.warn({ err: describeError(error) }, 'calendar check failed');
    if (!app.calendar.connected(user.id)) {
      replan(app, user, card);
      return failed(chip.kind, 'calendar_disconnected', 'NOT SENT', 'Calendar is off.');
    }
    release(app, user, card);
    return failed(
      chip.kind,
      'upstream_error',
      'NOT SENT',
      'Could not check your calendar. Try again.',
    );
  }

  const timings: ActionTimings = {};
  let messageId: number;
  let eventId: string | null = null;
  let lines: string[] = [];
  let linkPending = false;

  const sendFailed = (error: Parameters<typeof toFailure>[0], extra: string[]): Outcome => {
    const failure = toFailure(error, chip.id);
    app.cards.fail(card.id, failure, app.now());
    publishCard(app, user.id, card.id);
    return failed(
      chip.kind,
      failure.code,
      failure.code === 'unknown_outcome' ? 'CHECK TELEGRAM' : 'NOT SENT',
      failure.reason,
      ...extra,
    );
  };

  if (chip.effect.type === 'book') {
    const { start, end } = chip.effect;
    const booked = await bookMeeting(app, user, card, chip, connection, {
      start,
      end,
      tz,
      // A retry is a new booking attempt, so it needs a new request id.
      requestId: `${card.id}-${chip.id}-${clientActionId}`,
    });
    if (booked.stage === 'calendar_failed') {
      release(app, user, card);
      return failed(
        chip.kind,
        'upstream_error',
        'NOT SENT',
        'Calendar did not confirm the event.',
        'Check your calendar before retrying.',
      );
    }
    if (booked.stage === 'send_failed') {
      return sendFailed(booked.send.error, booked.eventKept ? ['Event kept in calendar.'] : []);
    }
    messageId = booked.messageId;
    eventId = booked.eventId;
    linkPending = !booked.linkSent;
    timings.eventCreated = booked.eventCreatedAt;
    if (booked.meetReadyAt) timings.meetReady = booked.meetReadyAt;
    lines = [
      `Event ${formatTime(start, style)}-${formatClock(end, style)} created`,
      booked.linkSent ? 'Meet link sent' : 'Meet link to follow',
    ];
  } else {
    const sent = await sendAsOwner(app, {
      connectionId: connection.id,
      chatId: card.chatId,
      text: chip.text,
      replyTo: card.messageId,
    });
    if (!sent.ok) return sendFailed(sent.error, []);
    messageId = sent.messageId;
  }
  timings.tgSent = app.now();

  // Record the delivery before any further network work.
  const sentId = newId('snt');
  app.activity.recordSent({
    id: sentId,
    userId: user.id,
    cardId: card.id,
    connectionId: connection.id,
    chatId: card.chatId,
    messageIds: [messageId],
    eventId,
    promiseId: null,
    sentAt: timings.tgSent,
  });
  app.cards.transition(card.id, ['sending'], 'sent', app.now());
  publishCard(app, user.id, card.id);

  if (chip.effect.type === 'offer' && chip.kind === 'counter') {
    lines = [`Offered ${chip.effect.times.map((t) => formatTime(t, style)).join(', ')}`];
  }
  if (chip.effect.type === 'promise') {
    const { promiseId, reminderSaved } = await savePromise(app, user.id, {
      cardId: card.id,
      chatId: card.chatId,
      connectionId: connection.id,
      counterpart: card.senderName,
      dueAt: chip.effect.dueAt,
      said: chip.text,
      reminder: chip.effect.reminder,
      tz,
    });
    app.db.prepare('UPDATE sent_messages SET promise_id = ? WHERE id = ?').run(promiseId, sentId);
    lines = [
      `Promise ${formatTime(chip.effect.dueAt, style)} saved`,
      reminderSaved ? 'Reminder in your calendar' : 'No calendar reminder',
    ];
  }
  if (lines.length === 0) lines = ['Reply delivered'];

  await markRead(app, connection, card.chatId, card.messageId);

  if (linkPending && eventId) {
    const booking = { eventId, sentId, tz };
    app.tasks.run('meet-follow-up', () => followUpWithLink(app, user, card, connection, booking));
  }
  return {
    result: { ok: true, kind: chip.kind, title: `SENT to ${name}`, lines },
    timings,
  };
}

async function perform(
  app: AppContext,
  user: User,
  card: Card,
  kind: ChipKind,
  chip: PlannedChip | null,
  clientActionId: string,
): Promise<Outcome> {
  const now = app.now();
  if (kind === 'later') {
    const meetingEnd = inMeeting(user, now) ? (user.forcedOnUntil ?? user.meetingEnd) : null;
    const until = meetingEnd && meetingEnd > now ? meetingEnd : now + LATER_OUTSIDE_MEETING;
    if (!['drafting', 'ready', 'failed', 'readonly'].includes(card.state)) {
      return failed(kind, 'conflict', 'ALREADY HANDLED');
    }
    app.cards.later(card.id, until, now);
    publishCard(app, user.id, card.id);
    const at = formatTime(until, timeStyle(app, user));
    return { result: { ok: true, kind, title: 'LATER', lines: [`Back at ${at}`] } };
  }
  if (kind === 'dismiss') {
    app.cards.transition(card.id, ['ready', 'failed', 'readonly'], 'dismissed', now);
    publishCard(app, user.id, card.id);
    return { result: { ok: true, kind, title: 'CLEARED', lines: [] } };
  }
  if (kind === 'open_telegram' || !chip) {
    return {
      result: { ok: true, kind, title: 'OPEN TELEGRAM', lines: ['Reply there on your phone'] },
    };
  }

  const connection = app.users.connection(card.connectionId);
  if (!connection?.enabled) {
    return failed(
      kind,
      'telegram_disconnected',
      'NOT SENT',
      'Telegram is off. Reconnect on phone.',
    );
  }
  if (!connection.canReply || card.receivedAt < now - DAY) {
    app.cards.fail(
      card.id,
      { code: 'cannot_reply', reason: 'Replying is not allowed here.', retryChipId: null },
      now,
    );
    publishCard(app, user.id, card.id);
    return failed(kind, 'cannot_reply', 'NOT SENT', 'Replying is not allowed here.');
  }
  if (!app.cards.transition(card.id, ['ready', 'failed'], 'sending', now)) {
    return failed(kind, 'conflict', 'ALREADY HANDLED', 'Nothing more was sent.');
  }
  publishCard(app, user.id, card.id);
  try {
    return await deliver(app, user, card, chip, connection, clientActionId);
  } catch (error) {
    // An unexpected fault after the lock: do not claim either outcome.
    app.log.error({ cardId: card.id, err: describeError(error) }, 'action crashed');
    const current = app.cards.get(user.id, card.id);
    if (current?.state === 'sending') {
      app.cards.fail(
        card.id,
        {
          code: 'unknown_outcome',
          reason: 'Something failed. Check the chat before sending again.',
          retryChipId: null,
        },
        app.now(),
      );
      publishCard(app, user.id, card.id);
    }
    return failed(kind, 'unknown_outcome', 'CHECK TELEGRAM', 'The result is unknown.');
  }
}

export async function actOnCard(
  app: AppContext,
  user: User,
  cardId: string,
  chipId: string,
  clientActionId: string,
): Promise<ActResult> {
  const card = app.cards.get(user.id, cardId);
  if (!card) throw new NotFound('card');
  const resolved = resolveChip(card, chipId);
  if (!resolved) {
    publishCard(app, user.id, card.id);
    return {
      ok: false,
      kind: 'custom',
      code: 'conflict',
      title: 'Replies changed',
      lines: ['Nothing was sent. Pick again.'],
    };
  }

  const tap = app.now();
  const started = app.activity.beginAction({
    id: newId('act'),
    userId: user.id,
    cardId: card.id,
    clientActionId,
    action: 'card',
    chipKind: resolved.kind,
    chipIndex: card.chips.findIndex((c) => c.id === resolved.chip?.id),
    chipsSource: card.chipsSource,
    timings: { ingest: card.receivedAt, ready: card.updatedAt, tap },
    now: tap,
  });
  if (!started.fresh) {
    return (
      started.result ?? {
        ok: false,
        kind: resolved.kind,
        code: 'in_progress',
        title: 'STILL SENDING',
        lines: [],
      }
    );
  }

  const outcome = await perform(app, user, card, resolved.kind, resolved.chip, clientActionId);
  const done = app.now();
  app.activity.finishAction(user.id, clientActionId, outcome.result, {
    ...outcome.timings,
    done,
  });
  app.log.info(
    {
      cardId: card.id,
      kind: resolved.kind,
      result: outcome.result.ok ? 'ok' : outcome.result.code,
      ms: done - tap,
      tapToSentMs: outcome.timings?.tgSent ? outcome.timings.tgSent - tap : undefined,
    },
    'act.done',
  );
  app.tasks.run('status', () => publishStatus(app, user.id));
  return outcome.result;
}
