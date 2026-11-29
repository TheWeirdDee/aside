/** Turns stored records into measured, glasses-safe views (PRD 9.3-9.5). */
import {
  fitLine,
  fitLines,
  fitListLabel,
  toGlassesSafe,
  type CardView,
  type CardViewState,
  type Chip,
  type Intent,
  type PromiseView,
} from '@aside/shared';
import type { PromiseRecord } from '../db/activity.ts';
import type { Card } from '../db/cards.ts';
import { MINUTE } from '../domain.ts';
import { formatTime, type TimeStyle } from './format.ts';

const PHRASES: Record<Intent, string> = {
  schedule_request: 'asks for a time',
  availability_question: "asks if you're free",
  eta_status: 'asks where you are',
  yes_no_question: 'asks yes or no',
  info_request: 'needs something',
  fyi: 'FYI',
  greeting: 'says hi',
  other: 'new message',
};

const NAME_LIMIT = 18;

export const LATER: Chip = { id: 'later', kind: 'later', label: 'Later' };

/** Upper-case sender name; names the font cannot draw fall back to the handle. */
export function headerName(name: string, handle: string | null): string {
  const safe = toGlassesSafe(name) || (handle ? toGlassesSafe(`@${handle}`) : '') || 'Contact';
  const upper = toGlassesSafe(safe.toUpperCase()) || 'CONTACT';
  const chars = Array.from(upper);
  return chars.length <= NAME_LIMIT
    ? upper
    : `${chars
        .slice(0, NAME_LIMIT - 1)
        .join('')
        .trimEnd()}.`;
}

export function firstName(name: string, handle: string | null): string {
  const first = toGlassesSafe(name).split(' ')[0] ?? '';
  return fitLine(first || (handle ? `@${handle}` : 'contact'), 220);
}

export function quoteMessage(excerpt: string | null): string {
  const safe = toGlassesSafe(excerpt ?? '');
  if (!safe) return '[message in a script the glasses cannot show]';
  if (safe.startsWith('[') && safe.endsWith(']')) return safe;
  const fitted = fitLines(`"${safe}"`, 2);
  return fitted.endsWith('"') ? fitted : fitLines(`"${safe}`, 2);
}

function viewState(card: Card): CardViewState {
  switch (card.state) {
    case 'ready':
      return 'ready';
    case 'sending':
      return 'sending';
    case 'failed':
      return 'failed';
    case 'readonly':
      return 'readonly';
    default:
      return 'drafting';
  }
}

export function renderCard(card: Card, vip: boolean): CardView {
  const state = viewState(card);
  const merged = card.mergedCount > 0 ? ` +${card.mergedCount}` : '';
  let phrase = `${card.intent ? PHRASES[card.intent] : 'new message'}${merged}`;
  let message = quoteMessage(card.excerpt);
  let chips: Chip[];

  if (state === 'drafting') {
    chips = [{ id: 'drafting', kind: 'open_telegram', label: 'Drafting replies...' }, LATER];
  } else if (state === 'sending') {
    chips = [{ id: 'sending', kind: 'open_telegram', label: 'Sending...' }];
  } else if (state === 'readonly') {
    phrase = 'cannot reply';
    chips = [
      { id: 'open', kind: 'open_telegram', label: "Can't reply here - open Telegram" },
      LATER,
    ];
  } else if (state === 'failed') {
    const unknown = card.failure?.code === 'unknown_outcome';
    phrase = unknown ? 'CHECK TELEGRAM' : 'NOT SENT';
    message = fitLines(toGlassesSafe(card.failure?.reason ?? 'Sending failed.'), 2);
    chips = card.failure?.retryChipId
      ? [{ id: 'retry', kind: 'retry', label: 'Retry' }, LATER]
      : [{ id: 'dismiss', kind: 'dismiss', label: 'Checked - dismiss' }, LATER];
  } else {
    chips = [
      ...card.chips
        .filter((c) => c.kind !== 'custom')
        .map((c) => ({ id: c.id, kind: c.kind, label: fitListLabel(c.label) })),
      LATER,
    ];
  }

  return {
    id: card.id,
    headerName: headerName(card.senderName, card.senderHandle),
    headerPhrase: phrase,
    message,
    priority: card.priority,
    vip,
    state,
    chips,
    chatId: card.chatId,
    receivedAt: card.receivedAt,
  };
}

export function renderPromise(p: PromiseRecord, style: TimeStyle): PromiseView {
  const due = p.dueAt <= style.now + MINUTE ? 'due now' : `due ${formatTime(p.dueAt, style)}`;
  const said = p.summary ? `You said: "${toGlassesSafe(p.summary)}"` : 'You promised a reply.';
  return {
    id: p.id,
    counterpart: p.counterpart,
    dueAt: p.dueAt,
    header: fitLine(`PROMISE · ${headerName(p.counterpart, null)} · ${due}`),
    message: fitLines(said, 2),
    chips: [
      { id: 'p_call', kind: 'promise_call_now', label: 'Free now - call you?' },
      { id: 'p_snooze', kind: 'promise_snooze', label: 'Need 15 more min' },
      { id: 'p_done', kind: 'promise_done', label: 'Mark done' },
    ],
  };
}
