import type { ActResult, CardView, PromiseView, StateSnapshot, StatusView } from '@aside/shared';

export const NOW = 1_800_000_000_000;

export const card = (over: Partial<CardView> = {}): CardView => ({
  id: 'crd_1',
  headerName: 'ADA OKAFOR',
  headerPhrase: 'asks for a time',
  message: '"can we jump on a call at 3?"',
  priority: 'normal',
  vip: false,
  state: 'ready',
  chips: [
    { id: 'r1c1', kind: 'accept_book', label: 'Yes, 3pm works - send Meet link' },
    { id: 'r1c2', kind: 'counter', label: 'Offer 3:30pm or 4:15pm' },
    { id: 'r1c3', kind: 'defer_promise', label: 'In a call - reply at 2:31pm' },
    { id: 'later', kind: 'later', label: 'Later' },
  ],
  chatId: 900,
  receivedAt: NOW,
  ...over,
});

export const status = (over: Partial<StatusView> = {}): StatusView => ({
  meeting: { on: true, until: NOW + 1_500_000, forced: false },
  waiting: 1,
  held: 0,
  promisesDue: 0,
  telegram: 'ok',
  calendar: 'ok',
  replay: false,
  line: 'BUSY TILL 2:30pm · 1 WAITING',
  unsendUntil: null,
  ...over,
});

export const promise = (over: Partial<PromiseView> = {}): PromiseView => ({
  id: 'prm_1',
  counterpart: 'Tunde Bello',
  dueAt: NOW,
  header: 'PROMISE · TUNDE BELLO · due now',
  message: 'You said: "I\'ll get back to you at 2:31pm"',
  chips: [
    { id: 'p_call', kind: 'promise_call_now', label: 'Free now - call you?' },
    { id: 'p_snooze', kind: 'promise_snooze', label: 'Need 15 more min' },
    { id: 'p_done', kind: 'promise_done', label: 'Mark done' },
  ],
  ...over,
});

export const snapshot = (over: Partial<StateSnapshot> = {}): StateSnapshot => ({
  cursor: 10,
  status: status(),
  queue: [card()],
  promisesDue: [],
  recent: [],
  ...over,
});

export const sentResult: ActResult = {
  ok: true,
  kind: 'accept_book',
  title: 'SENT to Ada',
  lines: ['Event 3pm-3:30pm created', 'Meet link sent'],
};
