/**
 * Guards on model-drafted replies (P2). A draft is shown on the glasses word for
 * word and sent exactly as shown, so it must fit one row, and it may not carry
 * links, figures, dates, money or credentials: those only ever come from code.
 */
import { fitListLabel, toGlassesSafe } from '@aside/shared';

export const MAX_SUGGESTION_LENGTH = 40;
export const MAX_SUGGESTIONS = 2;

const LINK = /https?:|www\.|\b[a-z0-9-]+\.(com|net|org|io|me|ly|app|co|xyz|link)\b|@\w|\{\{|\}\}/i;
const DATE_WORDS =
  /\b(today|tomorrow|tonight|yesterday|noon|midnight|morning|afternoon|evening|week|month|monday|tuesday|wednesday|thursday|friday|saturday|sunday|january|february|march|april|june|july|august|september|october|november|december|o'clock)\b/i;
const MONEY_OR_SECRETS =
  /[$€£₦¥]|\b(pay|paid|paying|payment|transfer|invoice|wallet|bank|crypto|usdt|btc|eth|money|password|passcode|otp|pin|code|seed|credit card)\b/i;

export type Rejection =
  'empty' | 'does_not_fit' | 'unshowable' | 'link' | 'number' | 'date' | 'sensitive';

export function checkSuggestion(text: string): Rejection | null {
  const trimmed = text.trim();
  if (!trimmed) return 'empty';
  // What cannot be drawn exactly cannot be approved by reading it.
  if (toGlassesSafe(trimmed) !== trimmed) return 'unshowable';
  if (trimmed.length > MAX_SUGGESTION_LENGTH || fitListLabel(trimmed) !== trimmed) {
    return 'does_not_fit';
  }
  if (LINK.test(trimmed)) return 'link';
  if (/\d/.test(trimmed)) return 'number';
  if (DATE_WORDS.test(trimmed)) return 'date';
  if (MONEY_OR_SECRETS.test(trimmed)) return 'sensitive';
  return null;
}

/** Normalises model output and keeps the drafts that pass, without repeats. */
export function acceptSuggestions(drafts: readonly string[]): string[] {
  const kept: string[] = [];
  for (const draft of drafts) {
    // Typographic quotes and dashes are normalised, not treated as a failure.
    const text = draft.replace(/[‘’]/g, "'").replace(/[“”]/g, '"').replace(/[–—]/g, '-').trim();
    const repeat = kept.some((k) => k.toLowerCase() === text.toLowerCase());
    if (!repeat && checkSuggestion(text) === null) kept.push(text);
    if (kept.length === MAX_SUGGESTIONS) break;
  }
  return kept;
}
