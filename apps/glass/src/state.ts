/** Plugin state and the pure functions that evolve it. */
import type {
  ActResult,
  CardView,
  PairStart,
  PromiseView,
  PushEvent,
  RecentAction,
  StateSnapshot,
  StatusView,
  VoiceResult,
} from '@aside/shared';

export type Overlay =
  | { type: 'sent'; result: ActResult; until: number }
  | { type: 'listening'; cardId: string; startedAt: number; level: number; countdown: boolean }
  | { type: 'transcribing'; cardId: string }
  | { type: 'voice'; result: VoiceResult }
  | { type: 'digest' }
  | { type: 'notice'; title: string; lines: string[]; until: number };

export interface State {
  phase: 'starting' | 'pairing' | 'ready' | 'revoked';
  pair: PairStart | null;
  status: StatusView | null;
  queue: CardView[];
  promises: PromiseView[];
  recent: RecentAction[];
  /** The card on screen; it stays until answered or removed (FR-CARD-04). */
  currentId: string | null;
  /** An action in flight. The card is frozen and further taps are ignored. */
  busy: { card: CardView | null; label: string } | null;
  overlay: Overlay | null;
  /** Set from the after-meeting digest: due promises come before queued cards. */
  promiseFirst: boolean;
  /** When the connection was lost; null while online. */
  offlineSince: number | null;
  cursor: number;
}

export const initialState: State = {
  phase: 'starting',
  pair: null,
  status: null,
  queue: [],
  promises: [],
  recent: [],
  currentId: null,
  busy: null,
  overlay: null,
  promiseFirst: false,
  offlineSince: null,
  cursor: 0,
};

const RANK = { high: 0, normal: 1, low: 2 } as const;

export function sortQueue(queue: CardView[]): CardView[] {
  return [...queue].sort(
    (a, b) => RANK[a.priority] - RANK[b.priority] || a.receivedAt - b.receivedAt,
  );
}

/**
 * Keeps the shown card if it still exists; otherwise surfaces the next one worth
 * interrupting for. Low-priority cards wait for a tap.
 */
export function chooseCurrent(queue: CardView[], currentId: string | null): string | null {
  if (currentId && queue.some((c) => c.id === currentId)) return currentId;
  return queue.find((c) => c.priority !== 'low')?.id ?? null;
}

export function currentCard(state: State): CardView | null {
  return state.queue.find((c) => c.id === state.currentId) ?? null;
}

function withQueue(state: State, queue: CardView[]): State {
  const sorted = sortQueue(queue);
  return { ...state, queue: sorted, currentId: chooseCurrent(sorted, state.currentId) };
}

export function applySnapshot(state: State, snapshot: StateSnapshot): State {
  return withQueue(
    {
      ...state,
      status: snapshot.status,
      promises: snapshot.promisesDue,
      promiseFirst: state.promiseFirst && snapshot.promisesDue.length > 0,
      recent: snapshot.recent,
      cursor: snapshot.cursor,
    },
    snapshot.queue,
  );
}

/** Meeting ON to OFF with work waiting opens the digest (FR-MEET-03). */
function applyStatus(state: State, status: StatusView): State {
  const ended = state.status?.meeting.on === true && !status.meeting.on;
  const pending = status.waiting > 0 || status.promisesDue > 0 || state.promises.length > 0;
  const free = state.overlay === null || state.overlay.type === 'sent';
  return {
    ...state,
    status,
    overlay: ended && pending && free && !state.busy ? { type: 'digest' } : state.overlay,
  };
}

export function applyEvent(state: State, event: PushEvent): State {
  const next = { ...state, cursor: Math.max(state.cursor, event.seq) };
  switch (event.type) {
    case 'card.upsert': {
      const others = next.queue.filter((c) => c.id !== event.data.id);
      return withQueue(next, [...others, event.data]);
    }
    case 'card.remove': {
      const updated = withQueue(
        next,
        next.queue.filter((c) => c.id !== event.data.id),
      );
      const stale =
        next.overlay &&
        (next.overlay.type === 'voice' ? next.overlay.result.cardId : null) === event.data.id;
      return stale ? { ...updated, overlay: null } : updated;
    }
    case 'status.update':
      return applyStatus(next, event.data);
    case 'promise.due':
      return {
        ...next,
        promises: [...next.promises.filter((p) => p.id !== event.data.id), event.data],
      };
    case 'promise.remove': {
      const promises = next.promises.filter((p) => p.id !== event.data.id);
      return { ...next, promises, promiseFirst: next.promiseFirst && promises.length > 0 };
    }
    case 'device.revoked':
      return { ...next, phase: 'revoked' };
  }
}
