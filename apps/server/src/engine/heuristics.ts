/**
 * Deterministic classifier used when the model is unavailable or too slow. It only
 * reads clear wording; anything ambiguous yields no proposed time.
 */
import type { Intent } from '@aside/shared';
import { DAY, HOUR, MINUTE, type Classification } from '../domain.ts';
import { fromLocal, toLocal } from './time.ts';

const WEEKDAYS = ['sunday', 'monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday'];

const WITH_MERIDIEM = /\b(\d{1,2})(?:[:.](\d{2}))?\s?(a\.?m\.?|p\.?m\.?)(?![a-z])/gi;
const WITH_COLON = /\b([01]?\d|2[0-3]):([0-5]\d)\b(?!\s?[ap]\.?m)/gi;
const BARE_AT =
  /\bat\s+(\d{1,2})\b(?![:.]\d)(?!\s?(?:[ap]\.?m|%|st\b|nd\b|rd\b|th\b|k\b|usd|people|of\b|days?|hours?|mins?|minutes?|weeks?|months?|dollars?))/gi;
const NOON = /\bnoon\b/gi;

interface Clock {
  hour: number;
  minute: number;
  index: number;
}

function guessHour(hour: number): number {
  // A bare "at 3" means the afternoon; "at 9" means the morning.
  return hour >= 1 && hour <= 7 ? hour + 12 : hour;
}

export function findClocks(text: string): Clock[] {
  const found: Clock[] = [];
  const taken: Array<[number, number]> = [];
  const add = (m: RegExpMatchArray, hour: number, minute: number): void => {
    const start = m.index ?? 0;
    const end = start + m[0].length;
    if (hour > 23 || minute > 59 || taken.some(([s, e]) => start < e && end > s)) return;
    taken.push([start, end]);
    found.push({ hour, minute, index: start });
  };
  for (const m of text.matchAll(WITH_MERIDIEM)) {
    const raw = Number(m[1]);
    if (raw < 1 || raw > 12) continue;
    const pm = (m[3] ?? '').toLowerCase().startsWith('p');
    add(m, (raw % 12) + (pm ? 12 : 0), Number(m[2] ?? 0));
  }
  for (const m of text.matchAll(WITH_COLON)) add(m, guessHour(Number(m[1])), Number(m[2]));
  for (const m of text.matchAll(BARE_AT)) add(m, guessHour(Number(m[1])), 0);
  for (const m of text.matchAll(NOON)) add(m, 12, 0);
  return found.sort((a, b) => a.index - b.index);
}

function dayOffset(text: string, now: number, tz: string): number | null {
  const lower = text.toLowerCase();
  if (/\bday after tomorrow\b/.test(lower)) return 2;
  if (/\b(tomorrow|tmrw|tmr)\b/.test(lower)) return 1;
  const today = toLocal(now, tz).weekday;
  const named = WEEKDAYS.findIndex((d) => new RegExp(`\\b${d}\\b`).test(lower));
  if (named >= 0) return (named - today + 7) % 7 || 7;
  // Dates written out are ambiguous here; leave them to the model.
  if (/\bnext week\b|\b\d{1,2}(st|nd|rd|th)\b|\b\d{1,2}\/\d{1,2}\b/.test(lower)) return null;
  return 0;
}

export function extractTimes(text: string, now: number, tz: string): number[] {
  const offset = dayOffset(text, now, tz);
  if (offset === null) return [];
  const today = toLocal(now, tz);
  const times = findClocks(text)
    .map((c) => fromLocal(today.year, today.month, today.day + offset, c.hour, c.minute, tz))
    .filter((t) => t >= now - HOUR && t <= now + 30 * DAY);
  return [...new Set(times)].slice(0, 3);
}

const RULES: ReadonlyArray<[Intent, RegExp]> = [
  [
    'availability_question',
    /\b(are you|you|r u)\s+(still\s+)?(free|available|around)\b|\bfree (at|tomorrow|later|this)\b/i,
  ],
  [
    'eta_status',
    /\bwhere are you\b|\beta\b|\bhow far\b|\bon your way\b|\brunning late\b|\bwhen (will|are) you (be |get)/i,
  ],
  [
    'schedule_request',
    /\b(call|meet|meeting|zoom|sync|catch ?up|jump on|hop on|schedule|reschedule|slot)\b/i,
  ],
  [
    'greeting',
    /^\s*(hi|hey|hello|yo|good (morning|afternoon|evening)|how are you( doing)?)[\s!.,?]*(there)?[\s!.,?]*$/i,
  ],
  [
    'fyi',
    /^\s*(fyi|heads up|just so you know|thanks|thank you|noted|ok(ay)?[.! ]*$|great[.! ]*$)/i,
  ],
  [
    'info_request',
    /\b(did you (see|get|check|read)|can you (send|share|check|confirm|forward)|could you (send|share|check|confirm|forward)|send me|share the|what(?:'s| is| are)|when is|which|how much|any update)\b/i,
  ],
  [
    'yes_no_question',
    /^\s*(is|are|can|could|do|does|did|will|would|have|has|should|shall)\b[^?]*\?/i,
  ],
];

export function classifyHeuristically(text: string, now: number, tz: string): Classification {
  const proposedTimes = extractTimes(text, now, tz);
  let intent: Intent = RULES.find(([, pattern]) => pattern.test(text))?.[0] ?? 'other';
  // "Can we talk at 3?" proposes a time even without a meeting word.
  if (
    proposedTimes.length > 0 &&
    /\?/.test(text) &&
    ['other', 'yes_no_question'].includes(intent)
  ) {
    intent = 'schedule_request';
  }
  const duration = /\b(\d{2,3})\s?(?:min|mins|minutes)\b/i.exec(text);
  const minutes = duration ? Number(duration[1]) : null;
  return {
    intent,
    proposedTimes:
      intent === 'schedule_request' || intent === 'availability_question' ? proposedTimes : [],
    durationMins:
      minutes !== null && minutes >= 10 && minutes * MINUTE <= 3 * HOUR ? minutes : null,
    urgency: /\b(urgent|asap|emergency)\b/i.test(text) ? 'high' : 'normal',
    language: 'en',
    suggestions: [],
    source: 'heuristic',
  };
}
