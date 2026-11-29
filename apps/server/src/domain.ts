/** Server-side domain types shared by the engine, actions and repositories. */
import { z } from 'zod';
import type { ChipKind, Intent, Priority } from '@aside/shared';

export const MINUTE = 60_000;
export const HOUR = 60 * MINUTE;
export const DAY = 24 * HOUR;

export function isTimeZone(value: string): boolean {
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: value });
    return true;
  } catch {
    return false;
  }
}

const hhmm = z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/);
const timeZone = z.string().max(64).refine(isTimeZone, 'unknown time zone');

export const prefsSchema = z
  .object({
    workDays: z.array(z.number().int().min(0).max(6)).max(7),
    workStart: hhmm,
    workEnd: hhmm,
    defaultCallMins: z.union([z.literal(15), z.literal(30), z.literal(45), z.literal(60)]),
    clock: z.enum(['12h', '24h']),
    showTzInReplies: z.boolean(),
    hideMeetingTitles: z.boolean(),
    tzOverride: timeZone.nullable(),
    /** Reported by the setup page; used when the calendar zone is unknown. */
    browserTz: timeZone.nullable(),
  })
  .refine((p) => p.workStart < p.workEnd, { message: 'work day must end after it starts' });

export type Prefs = z.infer<typeof prefsSchema>;

export const DEFAULT_PREFS: Prefs = {
  workDays: [1, 2, 3, 4, 5],
  workStart: '09:00',
  workEnd: '18:00',
  defaultCallMins: 30,
  clock: '12h',
  showTzInReplies: true,
  hideMeetingTitles: false,
  tzOverride: null,
  browserTz: null,
};

export interface Interval {
  start: number;
  end: number;
}

export interface CurrentEvent {
  title: string | null;
  start: number;
  end: number;
}

export interface CalendarContext {
  tz: string;
  now: number;
  /** Merged and sorted, next seven days. */
  busy: Interval[];
  current: CurrentEvent | null;
  /** The next meeting starting within twelve hours. */
  next?: CurrentEvent | null;
}

export interface Classification {
  intent: Intent;
  /** Times the sender proposed, as UTC milliseconds, validated by code. */
  proposedTimes: number[];
  durationMins: number | null;
  urgency: Priority;
  language: string;
  /** Replies drafted by the model and checked by code; empty without a model. */
  suggestions: string[];
  source: 'llm' | 'heuristic';
}

/** What a tap does besides sending text. Decided only by code. */
export type ChipEffect =
  | { type: 'none' }
  | { type: 'book'; start: number; end: number }
  | { type: 'offer'; times: number[]; durationMins: number }
  | { type: 'promise'; dueAt: number; reminder: boolean }
  | { type: 'status'; busyUntil: number | null };

export interface PlannedChip {
  id: string;
  kind: ChipKind;
  label: string;
  /** The exact message sent on a tap. May contain {{MEET_LINK}} for bookings. */
  text: string;
  effect: ChipEffect;
}

export const MEET_TOKEN = '{{MEET_LINK}}';

export type CardState =
  | 'drafting'
  | 'ready'
  | 'sending'
  | 'sent'
  | 'later'
  | 'answered_elsewhere'
  | 'dismissed'
  | 'expired'
  | 'failed'
  | 'readonly';

export const OPEN_STATES: readonly CardState[] = [
  'drafting',
  'ready',
  'sending',
  'later',
  'failed',
  'readonly',
];

export interface Failure {
  code: 'cannot_reply' | 'upstream_error' | 'unknown_outcome';
  reason: string;
  /** Chip to resend on Retry; absent when a retry could deliver twice. */
  retryChipId: string | null;
}
