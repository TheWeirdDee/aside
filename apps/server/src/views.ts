/** Meeting state, the card queue, the status line and what gets pushed to devices. */
import {
  fitLine,
  fitsLine,
  toGlassesSafe,
  type StateSnapshot,
  type StatusView,
} from '@aside/shared';
import { userTimeZone, type AppContext } from './context.ts';
import type { Card } from './db/cards.ts';
import type { User } from './db/users.ts';
import { MINUTE, type CalendarContext } from './domain.ts';
import { formatClock, formatTime, type TimeStyle } from './engine/format.ts';
import { renderCard, renderPromise } from './engine/render.ts';
import { byQueueOrder } from './engine/triage.ts';
import { describeError } from './log.ts';

export const UNSEND_WINDOW = 2 * MINUTE;

export interface Meeting {
  on: boolean;
  until: number | null;
  title: string | null;
  forced: boolean;
}

/** FR-MEET-01: a forced setting wins over the calendar until it expires. */
export function meetingState(user: User, calendar: CalendarContext | null, now: number): Meeting {
  if (user.forcedOffUntil && user.forcedOffUntil > now) {
    return { on: false, until: null, title: null, forced: true };
  }
  const current = calendar?.current && calendar.current.end > now ? calendar.current : null;
  if (user.forcedOnUntil && user.forcedOnUntil > now) {
    const until = Math.max(user.forcedOnUntil, current?.end ?? 0);
    return { on: true, until, title: current?.title ?? null, forced: true };
  }
  return current
    ? { on: true, until: current.end, title: current.title, forced: false }
    : { on: false, until: null, title: null, forced: false };
}

/** Synchronous view of meeting mode, from the last observed calendar state. */
export function inMeeting(user: User, now: number): boolean {
  if (user.forcedOffUntil && user.forcedOffUntil > now) return false;
  if (user.forcedOnUntil && user.forcedOnUntil > now) return true;
  return user.meetingEnd !== null && user.meetingEnd > now;
}

export async function readCalendar(app: AppContext, user: User): Promise<CalendarContext | null> {
  if (!app.calendar.connected(user.id)) return null;
  try {
    return await app.calendar.context(user);
  } catch (error) {
    app.log.warn({ userId: user.id, err: describeError(error) }, 'calendar unavailable');
    return null;
  }
}

const isVisible = (card: Card): boolean => card.state !== 'later';

/** Cards the glasses may show now; low-priority ones wait out a meeting. */
export function visibleQueue(app: AppContext, user: User): { queue: Card[]; held: number } {
  const open = app.cards.open(user.id).filter(isVisible);
  const meeting = inMeeting(user, app.now());
  const queue = open.filter((c) => !(meeting && c.priority === 'low')).sort(byQueueOrder);
  return { queue, held: open.length - queue.length };
}

export function timeStyle(app: AppContext, user: User, tz?: string): TimeStyle {
  return { tz: tz ?? userTimeZone(app, user), clock: user.prefs.clock, now: app.now() };
}

/** "Next 3pm · Design review", without the title when the user hides titles. */
function nextLine(app: AppContext, user: User, calendar: CalendarContext | null): string | null {
  const next = calendar?.next;
  if (!next || next.start <= app.now()) return null;
  const at = formatTime(next.start, timeStyle(app, user, calendar.tz));
  const title = user.prefs.hideMeetingTitles ? '' : toGlassesSafe(next.title ?? '');
  return fitLine(title ? `Next ${at} · ${title}` : `Next meeting ${at}`);
}

export function statusView(
  app: AppContext,
  user: User,
  meeting: Meeting,
  calendarContext: CalendarContext | null = null,
): StatusView {
  const now = app.now();
  const connection = app.users.activeConnection(user.id);
  const telegram = !connection?.enabled ? 'off' : connection.canReply ? 'ok' : 'no_reply_right';
  const calendar = app.calendar.connected(user.id) ? 'ok' : 'off';
  const { queue, held } = visibleQueue(app, user);
  const promisesDue = app.activity.openPromises(user.id).filter((p) => p.dueAt <= now).length;
  const lastSent = app.activity.lastSent(user.id, now - UNSEND_WINDOW);
  const unsendUntil =
    lastSent && connection?.canDeleteSent ? lastSent.sentAt + UNSEND_WINDOW : null;

  const parts: string[] = [];
  if (app.config.replay) parts.push('REPLAY');
  if (telegram === 'off') parts.push('TELEGRAM OFF - reconnect on phone');
  else if (telegram === 'no_reply_right') parts.push('ALLOW REPLIES in Telegram');
  else if (calendar === 'off') {
    const revoked = app.users.google(user.id)?.status === 'revoked';
    parts.push(revoked ? 'CALENDAR OFF - reconnect on phone' : 'NO CALENDAR');
  }
  if (meeting.on && meeting.until) {
    const style = timeStyle(app, user);
    parts.push(`BUSY TILL ${formatClock(meeting.until, style)}`);
  }
  if (queue.length > 0) parts.push(`${queue.length} WAITING`);
  if (promisesDue > 0) parts.push(`${promisesDue} PROMISE`);
  if (parts.length === 0) parts.push('NOT IN A MEETING');
  if (meeting.on && meeting.title && !user.prefs.hideMeetingTitles) {
    const title = toGlassesSafe(meeting.title);
    const short = title.length > 18 ? `${title.slice(0, 17).trimEnd()}.` : title;
    // The title is a nicety: it is shown whole or not at all.
    if (short && fitsLine([...parts, short].join(' · '))) parts.push(short);
  }

  return {
    meeting: { on: meeting.on, until: meeting.until, forced: meeting.forced },
    waiting: queue.length,
    held,
    promisesDue,
    telegram,
    calendar,
    replay: app.config.replay,
    line: fitLine(parts.join(' · ')),
    next: nextLine(app, user, calendarContext),
    unsendUntil,
  };
}

/** Reads the calendar, remembers the meeting end and returns the fresh status. */
export async function refreshStatus(
  app: AppContext,
  userId: number,
): Promise<{ user: User; status: StatusView } | null> {
  const before = app.users.get(userId);
  if (!before) return null;
  const calendar = await readCalendar(app, before);
  const connected = app.calendar.connected(userId);
  // Keep the last known meeting if the calendar is briefly unreachable.
  if (calendar || !connected) {
    app.users.setMeetingEnd(userId, calendar?.current?.end ?? null);
  }
  const user = app.users.get(userId);
  if (!user) return null;
  const meeting = meetingState(user, calendar, app.now());
  return { user, status: statusView(app, user, meeting, calendar) };
}

export async function publishStatus(app: AppContext, userId: number): Promise<void> {
  const fresh = await refreshStatus(app, userId);
  if (fresh) app.bus.publish(userId, 'status.update', fresh.status);
}

export function publishCard(app: AppContext, userId: number, cardId: string): void {
  const user = app.users.get(userId);
  const card = user && app.cards.get(userId, cardId);
  if (!user || !card) return;
  const open = ['drafting', 'ready', 'sending', 'failed', 'readonly'].includes(card.state);
  const held = card.priority === 'low' && inMeeting(user, app.now());
  if (!open || held) {
    app.bus.publish(userId, 'card.remove', { id: card.id });
    return;
  }
  const vip = app.cards.chat(userId, card.chatId)?.vip ?? false;
  app.bus.publish(userId, 'card.upsert', renderCard(card, vip));
}

export async function snapshot(app: AppContext, userId: number): Promise<StateSnapshot | null> {
  // Read the cursor first: anything published while building is replayed, not lost.
  const cursor = app.activity.lastPushSeq(userId);
  const fresh = await refreshStatus(app, userId);
  if (!fresh) return null;
  const { user, status } = fresh;
  const style = timeStyle(app, user);
  const vips = new Set(
    app.cards
      .chats(userId)
      .filter((c) => c.vip)
      .map((c) => c.chatId),
  );
  return {
    cursor,
    status,
    queue: visibleQueue(app, user).queue.map((c) => renderCard(c, vips.has(c.chatId))),
    promisesDue: app.activity
      .openPromises(userId)
      .filter((p) => p.dueAt <= app.now())
      .map((p) => renderPromise(p, style)),
    recent: app.activity.recentActions(userId, 5),
  };
}

export function formatDue(app: AppContext, user: User, at: number, tz?: string): string {
  return formatTime(at, timeStyle(app, user, tz));
}
