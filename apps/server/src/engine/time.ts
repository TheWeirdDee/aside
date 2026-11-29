/** Time-zone arithmetic on UTC milliseconds using only Intl (PRD 14.4). */
import { MINUTE } from '../domain.ts';

export interface LocalTime {
  year: number;
  month: number; // 1-12
  day: number;
  hour: number;
  minute: number;
  /** 0 = Sunday */
  weekday: number;
}

const formatters = new Map<string, Intl.DateTimeFormat>();

function formatter(tz: string): Intl.DateTimeFormat {
  let cached = formatters.get(tz);
  if (!cached) {
    cached = new Intl.DateTimeFormat('en-US', {
      timeZone: tz,
      hourCycle: 'h23',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
    });
    formatters.set(tz, cached);
  }
  return cached;
}

export function toLocal(ms: number, tz: string): LocalTime {
  const parts: Record<string, number> = {};
  for (const part of formatter(tz).formatToParts(ms)) {
    if (part.type !== 'literal') parts[part.type] = Number(part.value);
  }
  const { year = 0, month = 1, day = 1, hour = 0, minute = 0 } = parts;
  return {
    year,
    month,
    day,
    hour: hour % 24,
    minute,
    weekday: new Date(Date.UTC(year, month - 1, day)).getUTCDay(),
  };
}

function offsetAt(ms: number, tz: string): number {
  const l = toLocal(ms, tz);
  const asUtc = Date.UTC(l.year, l.month - 1, l.day, l.hour, l.minute);
  return asUtc - Math.floor(ms / MINUTE) * MINUTE;
}

/**
 * UTC instant for a wall-clock time. `day` may overflow the month. A time skipped
 * by a spring-forward transition resolves to the instant after the gap.
 */
export function fromLocal(
  year: number,
  month: number,
  day: number,
  hour: number,
  minute: number,
  tz: string,
): number {
  const wall = Date.UTC(year, month - 1, day, hour, minute);
  const first = wall - offsetAt(wall, tz);
  const second = wall - offsetAt(first, tz);
  if (first === second) return first;
  const matches = (t: number): boolean => t + offsetAt(t, tz) === wall;
  if (matches(first)) return matches(second) ? Math.min(first, second) : first;
  if (matches(second)) return second;
  return Math.max(first, second);
}

/** Whole local calendar days from `from` to `to`. */
export function dayDifference(from: number, to: number, tz: string): number {
  const a = toLocal(from, tz);
  const b = toLocal(to, tz);
  return Math.round(
    (Date.UTC(b.year, b.month - 1, b.day) - Date.UTC(a.year, a.month - 1, a.day)) / 86_400_000,
  );
}

export function roundUp(ms: number, stepMinutes: number): number {
  const step = stepMinutes * MINUTE;
  return Math.ceil(ms / step) * step;
}
