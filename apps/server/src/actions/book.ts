/** Booking on accept: event, Meet link, reply (FR-CAL-04/05). */
import type { AppContext } from '../context.ts';
import type { Card } from '../db/cards.ts';
import type { Connection, User } from '../db/users.ts';
import { MEET_TOKEN, MINUTE, type PlannedChip } from '../domain.ts';
import { formatTime, zoneAbbreviation } from '../engine/format.ts';
import { describeError } from '../log.ts';
import { timeStyle } from '../views.ts';
import { savePromise } from './promise.ts';
import { sendAsOwner, type SendOutcome } from './send.ts';

export const MEET_WAIT = 4_000;
export const MEET_FOLLOW_UP_WAIT = 30_000;

export type BookingOutcome =
  | { stage: 'calendar_failed' }
  | {
      stage: 'send_failed';
      send: Extract<SendOutcome, { ok: false }>;
      eventKept: boolean;
    }
  | {
      stage: 'sent';
      messageId: number;
      eventId: string;
      linkSent: boolean;
      eventCreatedAt: number;
      meetReadyAt: number | null;
    };

export async function bookMeeting(
  app: AppContext,
  user: User,
  card: Card,
  chip: PlannedChip,
  connection: Connection,
  window: { start: number; end: number; tz: string; requestId: string },
): Promise<BookingOutcome> {
  let event;
  try {
    event = await app.calendar.createMeeting(user.id, { with: card.senderName, ...window });
  } catch (error) {
    app.log.warn({ err: describeError(error) }, 'event not created');
    return { stage: 'calendar_failed' };
  }
  const eventCreatedAt = app.now();
  let link: string | null = null;
  try {
    link = await app.calendar.waitForMeetLink(user.id, event, MEET_WAIT);
  } catch (error) {
    app.log.warn({ err: describeError(error) }, 'meet link check failed');
  }
  const meetReadyAt = link ? app.now() : null;

  const style = timeStyle(app, user, window.tz);
  const zone = user.prefs.showTzInReplies ? ` (${zoneAbbreviation(window.start, window.tz)})` : '';
  const text = link
    ? chip.text.replaceAll(MEET_TOKEN, link)
    : `Yes, ${formatTime(window.start, style)} works${zone}. Meet link to follow.`;

  const send = await sendAsOwner(app, {
    connectionId: connection.id,
    chatId: card.chatId,
    text,
    replyTo: card.messageId,
  });
  if (!send.ok) {
    // Roll back only when nothing was delivered; a delivered invite keeps its event.
    const eventKept = send.error.kind === 'unknown_outcome';
    if (!eventKept) {
      try {
        await app.calendar.deleteEvent(user.id, event.id);
      } catch (error) {
        app.log.error({ err: describeError(error) }, 'event rollback failed');
        return { stage: 'send_failed', send, eventKept: true };
      }
    }
    return { stage: 'send_failed', send, eventKept };
  }
  return {
    stage: 'sent',
    messageId: send.messageId,
    eventId: event.id,
    linkSent: link !== null,
    eventCreatedAt,
    meetReadyAt,
  };
}

/**
 * Part of the accepted booking: sends the link once Google has it, or leaves a
 * promise due in five minutes if it never arrives.
 */
export async function followUpWithLink(
  app: AppContext,
  user: User,
  card: Card,
  connection: Connection,
  booking: { eventId: string; sentId: string; tz: string },
): Promise<void> {
  let link: string | null = null;
  try {
    link = await app.calendar.waitForMeetLink(
      user.id,
      { id: booking.eventId },
      MEET_FOLLOW_UP_WAIT,
    );
  } catch (error) {
    app.log.warn({ err: describeError(error) }, 'meet link unavailable');
  }
  // "Unsend last" removes the record; do not follow up on a withdrawn reply.
  if (!app.activity.sent(booking.sentId)) return;
  if (link) {
    const send = await sendAsOwner(app, {
      connectionId: connection.id,
      chatId: card.chatId,
      text: `Meet link: ${link}`,
      replyTo: null,
    });
    if (send.ok) {
      app.activity.addSentMessage(booking.sentId, send.messageId);
      return;
    }
  }
  await savePromise(app, user.id, {
    cardId: card.id,
    chatId: card.chatId,
    connectionId: connection.id,
    counterpart: card.senderName,
    dueAt: app.now() + 5 * MINUTE,
    said: 'Meet link to follow.',
    reminder: true,
    tz: booking.tz,
  });
}
