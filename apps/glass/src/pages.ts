/**
 * Every glasses screen, built from state by pure functions (PRD 9.2-9.7).
 * The canvas is 576x288 with a 27 px line; list rows are 40 px.
 */
import { fitLine, fitLines, SCREEN, VOICE, type CardView, type PromiseView } from '@aside/shared';
import { currentCard, type Overlay, type State } from './state.ts';

export interface TextBlock {
  id: number;
  name: string;
  y: number;
  height: number;
  padding: number;
  content: string;
  /** 4 is full brightness, 2 is dimmed. */
  color: 2 | 4;
  capture: boolean;
}

export interface ListBlock {
  id: number;
  name: string;
  y: number;
  height: number;
  items: string[];
}

export type Action =
  | { type: 'card'; cardId: string; chipId: string }
  | { type: 'promise'; promiseId: string; chipId: string }
  | { type: 'voice.send'; cardId: string; chipId: string }
  | { type: 'voice.again'; cardId: string }
  | { type: 'voice.cancel' }
  | { type: 'none' };

export interface MenuEntry {
  id: number;
  name: string;
}

export interface Page {
  key: 'pair' | 'idle' | 'card' | 'sent' | 'voice' | 'promise' | 'digest' | 'error';
  texts: TextBlock[];
  list: ListBlock | null;
  /** One action per list row. */
  actions: Action[];
  menu: MenuEntry[];
}

export const MENU = {
  markRead: 1,
  mute: 2,
  vip: 3,
  unsend: 4,
  speak: 5,
  meeting: 6,
  repair: 7,
} as const;

export const LEVEL_CELLS = 16;

const HEADER_H = 34;
const STATUS_Y = SCREEN.height - HEADER_H;
const OFFLINE_ERROR_AFTER = 60_000;

const header = (content: string, color: 2 | 4 = 4): TextBlock => ({
  id: 1,
  name: 'hdr',
  y: 0,
  height: HEADER_H,
  padding: 3,
  content: fitLine(content),
  color,
  capture: false,
});

const message = (content: string, height: number, color: 2 | 4 = 4): TextBlock => ({
  id: 2,
  name: 'msg',
  y: HEADER_H,
  height,
  padding: 3,
  content,
  color,
  capture: false,
});

/** The body of a page without a list; it receives the gestures. */
const body = (content: string): TextBlock => ({
  id: 3,
  name: 'body',
  y: HEADER_H,
  height: STATUS_Y - HEADER_H,
  padding: 3,
  content,
  color: 4,
  capture: true,
});

const statusBlock = (content: string): TextBlock => ({
  id: 4,
  name: 'status',
  y: STATUS_Y,
  height: HEADER_H,
  padding: 3,
  content: fitLine(content),
  color: 2,
  capture: false,
});

const list = (y: number, items: string[]): ListBlock => ({
  id: 5,
  name: 'opts',
  y,
  height: items.length * SCREEN.listItemHeight,
  items,
});

export function age(receivedAt: number, now: number): string {
  const seconds = Math.max(0, Math.floor((now - receivedAt) / 1000));
  if (seconds < 60) return 'now';
  if (seconds < 3600) return `${Math.floor(seconds / 60)}m`;
  return `${Math.floor(seconds / 3600)}h`;
}

export function cardHeader(card: CardView, now: number): string {
  const star = card.vip ? '★ ' : '';
  return `${star}${card.headerName} · ${age(card.receivedAt, now)} · ${card.headerPhrase}`;
}

function statusLine(state: State): string {
  if (state.offlineSince !== null) return 'OFFLINE - retrying...';
  return state.status?.line ?? '';
}

function menuFor(state: State, card: CardView | null, now: number): MenuEntry[] {
  const entries: MenuEntry[] = [];
  const unsend = (state.status?.unsendUntil ?? 0) > now;
  if (card) {
    entries.push(
      { id: MENU.markRead, name: 'Mark read' },
      { id: MENU.mute, name: 'Mute chat 1h' },
      { id: MENU.vip, name: card.vip ? 'Remove VIP' : 'Make VIP' },
    );
  }
  if (unsend) entries.push({ id: MENU.unsend, name: 'Unsend last' });
  if (card) entries.push({ id: MENU.speak, name: 'Speak a reply' });
  entries.push({
    id: MENU.meeting,
    name: state.status?.meeting.on ? 'Meeting off' : 'Meeting on',
  });
  if (!card) entries.push({ id: MENU.repair, name: 'Re-pair' });
  return entries;
}

const REPAIR_ONLY: MenuEntry[] = [{ id: MENU.repair, name: 'Re-pair' }];

function fullScreen(key: Page['key'], content: string, menu: MenuEntry[] = REPAIR_ONLY): Page {
  return {
    key,
    texts: [
      {
        id: 3,
        name: 'body',
        y: 0,
        height: SCREEN.height,
        padding: 16,
        content,
        color: 4,
        capture: true,
      },
    ],
    list: null,
    actions: [],
    menu,
  };
}

function textPage(
  state: State,
  key: Page['key'],
  title: string,
  content: string,
  now: number,
  statusText = statusLine(state),
): Page {
  return {
    key,
    texts: [header(title), body(content), statusBlock(statusText)],
    list: null,
    actions: [],
    menu: menuFor(state, null, now),
  };
}

function pairPage(state: State, now: number, replay: boolean): Page {
  const pair = state.pair;
  const label = replay ? 'ASIDE · REPLAY - sample data' : 'ASIDE';
  if (!pair) {
    const note = state.offlineSince === null ? 'Starting...' : 'Offline - retrying...';
    return fullScreen('pair', `${label}\n\n${note}`);
  }
  const minutes = Math.max(1, Math.ceil((pair.expiresAt - now) / 60_000));
  return fullScreen(
    'pair',
    [
      label,
      '',
      'Pair these glasses',
      fitLine(`1.  Send /setup to @${pair.botUsername}`, 530),
      `2.  Enter code   ${pair.code}`,
      '',
      `Expires in ${minutes} min`,
    ].join('\n'),
  );
}

function sentPage(state: State, overlay: Extract<Overlay, { type: 'sent' }>, now: number): Page {
  const { title, lines } = overlay.result;
  return textPage(state, 'sent', title, lines.map((l) => fitLine(l)).join('\n'), now);
}

export function levelBar(level: number): string {
  const filled = Math.max(0, Math.min(LEVEL_CELLS, Math.round(level)));
  return `${'━'.repeat(filled)}${'─'.repeat(LEVEL_CELLS - filled)}`;
}

function listeningPage(
  state: State,
  overlay: Extract<Overlay, { type: 'listening' }>,
  now: number,
): Page {
  const left = Math.max(0, VOICE.maxSeconds - Math.floor((now - overlay.startedAt) / 1000));
  const title = overlay.countdown ? 'LISTENING - tap to send' : 'LISTENING - release to send';
  const status = overlay.countdown ? `${Math.max(0, left - 9)}s left` : `Max ${VOICE.maxSeconds}s`;
  return textPage(state, 'voice', title, `\n${levelBar(overlay.level)}`, now, status);
}

function voicePage(state: State, overlay: Extract<Overlay, { type: 'voice' }>, now: number): Page {
  const { result } = overlay;
  const actions: Action[] = result.chips.map((chip) =>
    chip.id === 'again'
      ? { type: 'voice.again', cardId: result.cardId }
      : chip.id === 'cancel'
        ? { type: 'voice.cancel' }
        : { type: 'voice.send', cardId: result.cardId, chipId: chip.id },
  );
  return {
    key: 'voice',
    texts: [
      header('YOUR REPLY - check it'),
      // Three lines: the whole draft is visible before it can be sent.
      message(fitLines(result.draft, 3), 87),
      statusBlock(state.busy ? state.busy.label : `You said: "${result.transcript}"`),
    ],
    list: list(
      121,
      result.chips.map((c) => c.label),
    ),
    actions,
    menu: menuFor(state, null, now),
  };
}

function cardPage(state: State, card: CardView, now: number): Page {
  const dim = card.priority === 'low' ? 2 : 4;
  const waiting = state.queue.length;
  const status = state.busy ? state.busy.label : statusLine(state);
  return {
    key: 'card',
    texts: [
      header(cardHeader(card, now), dim),
      message(card.message, 60, dim),
      statusBlock(status || (waiting > 1 ? `${waiting} WAITING` : '')),
    ],
    list: list(
      94,
      card.chips.map((c) => c.label),
    ),
    actions: card.chips.map((chip) => ({ type: 'card', cardId: card.id, chipId: chip.id })),
    menu: menuFor(state, card, now),
  };
}

function promisePage(state: State, promise: PromiseView, now: number): Page {
  return {
    key: 'promise',
    texts: [
      header(promise.header),
      message(promise.message, 60),
      statusBlock(state.busy ? state.busy.label : statusLine(state)),
    ],
    list: list(
      94,
      promise.chips.map((c) => c.label),
    ),
    actions: promise.chips.map((chip) => ({
      type: 'promise',
      promiseId: promise.id,
      chipId: chip.id,
    })),
    menu: menuFor(state, null, now),
  };
}

function digestPage(state: State, now: number): Page {
  const lines: string[] = [];
  const due = state.promises;
  if (due.length > 0) {
    const names = due.map((p) => p.counterpart.split(' ')[0]).join(', ');
    lines.push(`${due.length} promise${due.length > 1 ? 's' : ''} due: ${names}`);
  }
  if (state.queue.length > 0) lines.push(`${state.queue.length} waiting`);
  lines.push('', 'Tap to open');
  return textPage(state, 'digest', 'MEETING ENDED', lines.map((l) => fitLine(l)).join('\n'), now);
}

function idlePage(state: State, now: number): Page {
  let content: string;
  if (state.offlineSince !== null) content = 'Offline - retrying...';
  else if (state.status?.telegram === 'off') {
    content = 'Telegram is off - reconnect on your phone';
  } else if (state.queue.length > 0) content = `${state.queue.length} waiting · tap to open`;
  else content = 'No one waiting.';
  const next = state.offlineSince === null ? state.status?.next : null;
  if (next) content = `${content}\n\n${next}`;
  return textPage(state, 'idle', 'ASIDE', content, now);
}

export function buildPage(state: State, now: number, replay: boolean): Page {
  if (state.phase === 'revoked') {
    return fullScreen('error', 'ASIDE\n\nThis device was removed.\nTap to pair again.');
  }
  if (state.phase !== 'ready') return pairPage(state, now, replay);
  if (state.offlineSince !== null && now - state.offlineSince > OFFLINE_ERROR_AFTER) {
    return textPage(state, 'error', 'ASIDE', 'Offline - retrying...\nTap to retry now', now);
  }

  const overlay = state.overlay;
  switch (overlay?.type) {
    case 'sent':
      return sentPage(state, overlay, now);
    case 'notice':
      return textPage(
        state,
        'sent',
        overlay.title,
        overlay.lines.map((l) => fitLines(l, 3)).join('\n'),
        now,
      );
    case 'listening':
      return listeningPage(state, overlay, now);
    case 'transcribing':
      return textPage(state, 'voice', 'ONE MOMENT', 'Writing your reply...', now);
    case 'voice':
      return voicePage(state, overlay, now);
    case 'digest':
      return digestPage(state, now);
    case undefined:
      break;
  }

  // While an action runs, the tapped card stays put under the progress line.
  if (state.busy?.card) return cardPage(state, state.busy.card, now);

  const card = currentCard(state);
  const promise = state.promises[0];
  // A due promise takes the screen when asked for, or when no answerable card holds it.
  if (promise && (state.promiseFirst || !card || card.state === 'drafting')) {
    return promisePage(state, promise, now);
  }
  return card ? cardPage(state, card, now) : idlePage(state, now);
}
