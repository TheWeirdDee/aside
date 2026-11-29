/**
 * Guards on model-written text (PRD 14.7, P2). A rewrite may change the wording
 * of a planned reply, never its facts, links or meaning. Failure means the
 * deterministic template is sent instead.
 */
import type { ChipKind } from '@aside/shared';
import { MEET_TOKEN } from '../domain.ts';

export const MAX_REPLY_LENGTH = 160;

const LINK = /https?:|www\.|\b[a-z0-9-]+\.(com|net|org|io|me|ly|app|co|xyz|link)\b|@\w/i;
const DATE_WORDS =
  /\b(today|tomorrow|tonight|yesterday|noon|midnight|morning|afternoon|evening|week|month|monday|tuesday|wednesday|thursday|friday|saturday|sunday|mon|tue|wed|thu|fri|sat|january|february|march|april|june|july|august|september|october|november|december)\b/i;
const MONEY_OR_SECRETS =
  /[$€£₦¥]|\b(pay|paid|paying|payment|transfer|invoice|wallet|bank|crypto|usdt|btc|eth|password|passcode|otp|pin|code|seed|credit card)\b/i;
const NEGATION = /\b(no|not|can't|cannot|won't|unable|unfortunately|sorry|afraid)\b/i;

export type Rejection =
  | 'empty'
  | 'too_long'
  | 'multiline'
  | 'link'
  | 'meet_token'
  | 'missing_fact'
  | 'invented_number'
  | 'invented_date'
  | 'sensitive'
  | 'polarity';

export function validateReply(
  text: string,
  chip: { kind: ChipKind; required: readonly string[]; template: string },
): Rejection | null {
  const trimmed = text.trim();
  if (!trimmed) return 'empty';
  if (trimmed.length > MAX_REPLY_LENGTH) return 'too_long';
  if (/[\r\n]/.test(trimmed)) return 'multiline';

  const tokens = trimmed.split(MEET_TOKEN).length - 1;
  if (tokens !== (chip.kind === 'accept_book' ? 1 : 0)) return 'meet_token';
  const withoutToken = trimmed.replaceAll(MEET_TOKEN, ' ');
  if (LINK.test(withoutToken) || /\{\{|\}\}/.test(withoutToken)) return 'link';

  const lower = trimmed.toLowerCase();
  if (chip.required.some((fact) => !lower.includes(fact.toLowerCase()))) return 'missing_fact';

  // Strip every fact the template carries; nothing time-like may remain.
  const zone = /\(([^)]+)\)/.exec(chip.template)?.[1];
  const facts = [...chip.required, ...(zone ? [`(${zone})`, zone] : [])]
    .filter((f) => f !== MEET_TOKEN)
    .sort((a, b) => b.length - a.length);
  let rest = withoutToken.toLowerCase();
  for (const fact of facts) rest = rest.replaceAll(fact.toLowerCase(), ' ');
  if (/\d/.test(rest)) return 'invented_number';
  if (DATE_WORDS.test(rest)) return 'invented_date';
  if (MONEY_OR_SECRETS.test(rest)) return 'sensitive';

  const negated = NEGATION.test(rest);
  if (chip.kind === 'no' && !negated) return 'polarity';
  if ((chip.kind === 'yes' || chip.kind === 'accept_book') && negated) return 'polarity';
  return null;
}
