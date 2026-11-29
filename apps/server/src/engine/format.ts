/** Every time string that reaches a person is formatted here (PRD 14.8). */
import { dayDifference, toLocal } from './time.ts';

export interface TimeStyle {
  tz: string;
  clock: '12h' | '24h';
  now: number;
}

const WEEKDAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

export function formatClock(ms: number, style: Pick<TimeStyle, 'tz' | 'clock'>): string {
  const { hour, minute } = toLocal(ms, style.tz);
  const mm = String(minute).padStart(2, '0');
  if (style.clock === '24h') return `${String(hour).padStart(2, '0')}:${mm}`;
  const h = hour % 12 === 0 ? 12 : hour % 12;
  return `${h}${minute === 0 ? '' : `:${mm}`}${hour < 12 ? 'am' : 'pm'}`;
}

export function dayPrefix(ms: number, style: Pick<TimeStyle, 'tz' | 'now'>): string {
  const days = dayDifference(style.now, ms, style.tz);
  if (days === 0) return '';
  if (days === 1) return 'tomorrow ';
  const local = toLocal(ms, style.tz);
  const weekday = WEEKDAYS[local.weekday] ?? '';
  if (days > 1 && days <= 6) return `${weekday} `;
  return `${weekday} ${local.day} ${MONTHS[local.month - 1] ?? ''} `;
}

export function formatTime(ms: number, style: TimeStyle): string {
  return `${dayPrefix(ms, style)}${formatClock(ms, style)}`;
}

/** "3:30pm or 4:15pm": the second day prefix is dropped when both fall on one day. */
export function formatPair(a: number, b: number, style: TimeStyle): [string, string] {
  const first = formatTime(a, style);
  const sameDay = dayDifference(a, b, style.tz) === 0;
  return [first, sameDay ? formatClock(b, style) : formatTime(b, style)];
}

export function formatRange(start: number, end: number, style: TimeStyle): string {
  return `${formatTime(start, style)}-${formatClock(end, style)}`;
}

const ABBREVIATION_LOCALES = ['en-US', 'en-GB', 'en-NG', 'en-ZA', 'en-IN', 'en-AU'];

/** A named abbreviation such as WAT or BST where Intl knows one, else GMT+n. */
export function zoneAbbreviation(ms: number, tz: string): string {
  let fallback = '';
  for (const locale of ABBREVIATION_LOCALES) {
    const name = new Intl.DateTimeFormat(locale, { timeZone: tz, timeZoneName: 'short' })
      .formatToParts(ms)
      .find((p) => p.type === 'timeZoneName')?.value;
    if (!name) continue;
    if (!/^(GMT|UTC)[+-]/.test(name)) return name;
    fallback ||= name;
  }
  return fallback || 'UTC';
}
