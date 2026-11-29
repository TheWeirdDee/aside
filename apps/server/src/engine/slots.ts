/** The slot engine (PRD 14.4). Pure: code, never the model, decides what is free. */
import { DAY, MINUTE, type CurrentEvent, type Interval } from '../domain.ts';
import { roundUp, toLocal } from './time.ts';

export const LEAD = 10 * MINUTE;
export const BUFFER = 5 * MINUTE;
export const GRID_MINUTES = 15;
export const HORIZON = 7 * DAY;

export interface SlotQuery {
  now: number;
  tz: string;
  durationMins: number;
  workDays: readonly number[];
  workStart: string;
  workEnd: string;
  busy: readonly Interval[];
}

function minutesOfDay(hhmm: string): number {
  const [h = '0', m = '0'] = hhmm.split(':');
  return Number(h) * 60 + Number(m);
}

export function mergeIntervals(intervals: readonly Interval[]): Interval[] {
  const sorted = intervals.filter((i) => i.end > i.start).sort((a, b) => a.start - b.start);
  const merged: Interval[] = [];
  for (const next of sorted) {
    const last = merged[merged.length - 1];
    if (last && next.start <= last.end) last.end = Math.max(last.end, next.end);
    else merged.push({ ...next });
  }
  return merged;
}

export function overlapsBusy(start: number, end: number, busy: readonly Interval[]): boolean {
  return busy.some((b) => b.start < end && b.end > start);
}

export function inWorkingHours(t: number, q: SlotQuery): boolean {
  const local = toLocal(t, q.tz);
  if (!q.workDays.includes(local.weekday)) return false;
  const start = local.hour * 60 + local.minute;
  return start >= minutesOfDay(q.workStart) && start + q.durationMins <= minutesOfDay(q.workEnd);
}

export function isFree(t: number, q: SlotQuery): boolean {
  if (t < q.now + LEAD) return false;
  if (!inWorkingHours(t, q)) return false;
  const end = t + q.durationMins * MINUTE;
  return !overlapsBusy(t - BUFFER, end + BUFFER, q.busy);
}

/** Up to `count` free grid times at or after `from`, spaced at least one call apart. */
export function nextFree(
  from: number,
  count: number,
  q: SlotQuery,
  exclude: readonly number[] = [],
): number[] {
  const found: number[] = [];
  const limit = q.now + HORIZON;
  const step = GRID_MINUTES * MINUTE;
  for (let t = roundUp(from, GRID_MINUTES); t < limit && found.length < count; t += step) {
    const previous = found[found.length - 1];
    if (previous !== undefined && t < previous + q.durationMins * MINUTE) continue;
    if (exclude.includes(t) || !isFree(t, q)) continue;
    found.push(t);
  }
  return found;
}

/** Earliest sensible time to offer: after the lead time and the current meeting. */
export function anchorTime(q: SlotQuery, current: CurrentEvent | null): number {
  const afterMeeting = current ? current.end + BUFFER : 0;
  return roundUp(Math.max(q.now + LEAD, afterMeeting), GRID_MINUTES);
}

export function alternatives(
  proposed: number | null,
  q: SlotQuery,
  current: CurrentEvent | null,
): number[] {
  const anchor = anchorTime(q, current);
  if (proposed === null) return nextFree(anchor, 2, q);
  // When the proposed time works, other offers must not overlap it.
  const start = isFree(proposed, q) ? proposed + q.durationMins * MINUTE : proposed;
  return nextFree(Math.max(start, anchor), 2, q, [proposed]);
}

/** FR-PROM-02: just after the meeting, else in an hour rounded up to five minutes. */
export function promiseDue(now: number, current: CurrentEvent | null): number {
  if (current && current.end > now) return current.end + MINUTE;
  return roundUp(now + 60 * MINUTE, 5);
}
