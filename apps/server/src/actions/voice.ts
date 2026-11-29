/**
 * Push-to-talk (FR-VOICE-01..05). Speech becomes a draft the user must confirm;
 * audio is held only in memory for the transcription call.
 */
import { z } from 'zod';
import { fitListLabel, lineCount, toGlassesSafe, type VoiceResult } from '@aside/shared';
import type { AppContext } from '../context.ts';
import type { User } from '../db/users.ts';
import { MINUTE, type CalendarContext, type PlannedChip } from '../domain.ts';
import { findClocks } from '../engine/heuristics.ts';
import { formatTime } from '../engine/format.ts';
import { nextFree, overlapsBusy, type SlotQuery } from '../engine/slots.ts';
import { fromLocal, toLocal } from '../engine/time.ts';
import { describeError } from '../log.ts';
import { readCalendar, timeStyle } from '../views.ts';
import { NotFound } from './promise.ts';

export const DRAFT_LINES = 3;
/** What fits on the confirmation screen. */
const MAX_REPLY_LENGTH = 160;

export class VoiceError extends Error {
  readonly status: 409 | 422 | 502 | 503;
  readonly code: string;
  constructor(status: 409 | 422 | 502 | 503, code: string, message: string) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

const NUMBER_WORDS = [
  'zero',
  'one',
  'two',
  'three',
  'four',
  'five',
  'six',
  'seven',
  'eight',
  'nine',
  'ten',
  'eleven',
  'twelve',
];

const digitsIn = (text: string): string[] => text.match(/\d+/g) ?? [];

/** The model may only use numbers the user said or free times code supplied. */
export function inventsNumbers(draft: string, transcript: string, facts: string[]): boolean {
  const spoken = transcript.toLowerCase().replace(/\b[a-z]+\b/g, (word) => {
    const index = NUMBER_WORDS.indexOf(word);
    return index >= 0 ? String(index) : word;
  });
  const allowed = new Set([...digitsIn(spoken), ...facts.flatMap(digitsIn)]);
  return digitsIn(draft).some((n) => !allowed.has(n));
}

/** Speech services write "04:30" for a spoken "four thirty". */
const tidyClocks = (text: string): string => text.replace(/\b0(\d:[0-5]\d)\b/g, '$1');

/** Without a model, send the user's own words, dropping a leading "tell him". */
export function plainDraft(transcript: string): string {
  const stripped = transcript.replace(
    /^\s*(please\s+)?(tell|say to|reply to)\s+(him|her|them)\s+(that\s+)?/i,
    '',
  );
  const text = tidyClocks(toGlassesSafe(stripped));
  const capital = text.charAt(0).toUpperCase() + text.slice(1);
  return /[.?!]$/.test(capital) ? capital : `${capital}.`;
}

/** True when a time named in the reply clashes with the calendar. */
export function findConflict(
  draft: string,
  calendar: CalendarContext,
  durationMins: number,
): number | null {
  const lower = draft.toLowerCase();
  const offset = /\btomorrow\b/.test(lower) ? 1 : 0;
  const today = toLocal(calendar.now, calendar.tz);
  for (const clock of findClocks(draft)) {
    const start = fromLocal(
      today.year,
      today.month,
      today.day + offset,
      clock.hour,
      clock.minute,
      calendar.tz,
    );
    const when = start < calendar.now ? start + 24 * 60 * MINUTE : start;
    if (overlapsBusy(when, when + durationMins * MINUTE, calendar.busy)) return when;
  }
  return null;
}

const rewriteSchema = {
  type: 'object',
  additionalProperties: false,
  required: ['text'],
  properties: { text: { type: 'string' } },
};

const REWRITE_SYSTEM = `Rewrite the user's spoken instruction into the Telegram reply they want to send, in their own voice.
Keep their meaning. If they mention a time, use it exactly as said. Add nothing they did not say.
One or two short sentences, at most ${MAX_REPLY_LENGTH} characters. No emojis, no links, no sign-off.`;

async function rewrite(
  app: AppContext,
  userId: number,
  transcript: string,
  freeTimes: string[],
): Promise<string> {
  const fallback = plainDraft(transcript);
  if (!app.llm) return fallback;
  try {
    const raw = await app.llm.json({
      userId,
      system: REWRITE_SYSTEM,
      input: JSON.stringify({ spoken: transcript, free_times: freeTimes }),
      schema: rewriteSchema,
      maxTokens: 300,
      timeoutMs: 2_500,
    });
    const text = toGlassesSafe(z.object({ text: z.string() }).parse(raw).text);
    const unsafe =
      !text ||
      text.length > MAX_REPLY_LENGTH ||
      /https?:|www\.|\{\{/.test(text) ||
      inventsNumbers(text, transcript, freeTimes);
    return unsafe ? fallback : text;
  } catch (error) {
    app.log.warn({ err: describeError(error) }, 'voice rewrite unavailable');
    return fallback;
  }
}

export async function draftVoiceReply(
  app: AppContext,
  user: User,
  cardId: string,
  pcm: Uint8Array,
): Promise<VoiceResult> {
  const card = app.cards.get(user.id, cardId);
  if (!card) throw new NotFound('card');
  if (card.state !== 'ready' && card.state !== 'failed') {
    throw new VoiceError(409, 'conflict', 'This card cannot take a voice reply right now.');
  }
  if (!app.stt) throw new VoiceError(503, 'voice_unavailable', 'Voice is not set up.');

  let transcript: string;
  try {
    transcript = await app.stt.transcribe(pcm, 'en');
  } catch (error) {
    app.log.warn({ err: describeError(error) }, 'transcription failed');
    throw new VoiceError(502, 'upstream_error', 'Could not transcribe. Try again.');
  }
  if (!transcript) throw new VoiceError(422, 'no_speech', 'Heard nothing. Try again.');

  const calendar = await readCalendar(app, user);
  const style = timeStyle(app, user, calendar?.tz);
  let freeTimes: string[] = [];
  if (calendar) {
    const query: SlotQuery = {
      now: calendar.now,
      tz: calendar.tz,
      durationMins: user.prefs.defaultCallMins,
      workDays: user.prefs.workDays,
      workStart: user.prefs.workStart,
      workEnd: user.prefs.workEnd,
      busy: calendar.busy,
    };
    freeTimes = nextFree(calendar.now, 3, query).map((t) => formatTime(t, style));
  }

  const draft = await rewrite(app, user.id, transcript, freeTimes);
  // The user must see exactly what will be sent.
  if (draft.length > MAX_REPLY_LENGTH || lineCount(draft) > DRAFT_LINES) {
    throw new VoiceError(422, 'too_long', 'Too long to check on screen. Say less.');
  }
  const busyAt = calendar ? findConflict(draft, calendar, user.prefs.defaultCallMins) : null;

  const current = app.cards.get(user.id, cardId);
  if (!current || current.revision !== card.revision) {
    throw new VoiceError(409, 'conflict', 'A new message arrived. Check it first.');
  }
  const previous = current.chips.filter((c) => c.kind === 'custom').length;
  const chip: PlannedChip = {
    id: `r${current.revision}v${previous + 1}`,
    kind: 'custom',
    label: fitListLabel(
      busyAt === null ? `Send: ${draft}` : `Busy at ${formatTime(busyAt, style)} - send anyway?`,
    ),
    text: draft,
    effect: { type: 'none' },
  };
  app.cards.setChips(
    cardId,
    [...current.chips.filter((c) => c.kind !== 'custom'), chip],
    app.now(),
  );

  return {
    cardId,
    transcript: toGlassesSafe(transcript).slice(0, 60),
    draft,
    chips: [
      {
        id: chip.id,
        kind: 'custom',
        label: busyAt === null ? 'Send this reply' : chip.label,
      },
      { id: 'again', kind: 'retry', label: 'Record again' },
      { id: 'cancel', kind: 'dismiss', label: 'Cancel' },
    ],
    conflict: busyAt !== null,
  };
}
