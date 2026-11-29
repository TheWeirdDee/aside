/** Connects gestures, the server and the screen. The only stateful module. */
import { VOICE, type ActResult } from '@aside/shared';
import { createRecording, type Recording } from './audio.ts';
import type { Glasses } from './bridge.ts';
import type { Input } from './input.ts';
import { ApiFailure, type Api } from './net/api.ts';
import { startStream, type Stream } from './net/stream.ts';
import { buildPage, MENU, type Action } from './pages.ts';
import { createRenderer } from './renderer.ts';
import { applyEvent, applySnapshot, currentCard, initialState, type State } from './state.ts';

export const TOKEN_KEY = 'aside.deviceToken';
export const RESUME_KEY = 'aside.resume';

export const SENT_MS = 1_500;
export const NOTICE_MS = 2_500;
/** A tap this soon after the screen changed was aimed at the previous screen. */
export const TAP_GUARD_MS = 350;
const COUNTDOWN_MS = 6_000;
const TICK_MS = 200;
const PAIR_POLL_MS = 2_000;

export interface Controller {
  start(): Promise<void>;
  input(input: Input): void;
  state(): State;
  stop(): void;
  /** Resolves once pending screen updates are drawn (tests). */
  idle(): Promise<void>;
}

export interface Deps {
  glasses: Glasses;
  api: Api;
  replay: boolean;
  now?: () => number;
  newId?: () => string;
  stream?: typeof startStream;
  onChange?: (state: State) => void;
  log?: (message: string) => void;
}

export function createController(deps: Deps): Controller {
  const { glasses, api } = deps;
  const now = deps.now ?? Date.now;
  const newId = deps.newId ?? (() => crypto.randomUUID());
  const log = deps.log ?? ((message: string) => console.log(message));
  const open = deps.stream ?? startStream;
  const renderer = createRenderer(glasses, {
    now,
    onError: (error) =>
      log(`render failed: ${error instanceof Error ? error.message : String(error)}`),
  });

  let state: State = initialState;
  let stream: Stream | null = null;
  let recording: Recording | null = null;
  let ticker: ReturnType<typeof setInterval> | null = null;
  let pairTimer: ReturnType<typeof setTimeout> | null = null;
  let resumeTimer: ReturnType<typeof setTimeout> | null = null;
  let stopped = false;
  /** Increments whenever pairing restarts, so stale loops give up. */
  let session = 0;

  const draw = (): void => {
    void renderer.render(buildPage(state, now(), deps.replay));
  };
  const set = (patch: Partial<State> | ((s: State) => State)): void => {
    state = typeof patch === 'function' ? patch(state) : { ...state, ...patch };
    deps.onChange?.(state);
    draw();
  };

  const offline = (): void => {
    if (state.offlineSince === null) set({ offlineSince: now() });
  };
  const online = (): void => {
    if (state.offlineSince !== null) set({ offlineSince: null });
  };

  const notice = (title: string, lines: string[]): void =>
    set({ overlay: { type: 'notice', title, lines, until: now() + NOTICE_MS } });

  const stopStream = (): void => {
    stream?.stop();
    stream = null;
  };

  const pair = async (mySession: number): Promise<void> => {
    set({ ...initialState, phase: 'pairing' });
    const retry = (ms: number, step: () => Promise<void>): void => {
      pairTimer = setTimeout(() => void step(), ms);
    };
    const begin = async (): Promise<void> => {
      if (stopped || mySession !== session) return;
      try {
        const started = await api.pairStart();
        if (mySession !== session) return;
        set({ pair: started, offlineSince: null });
        const check = async (): Promise<void> => {
          if (stopped || mySession !== session) return;
          try {
            const status = await api.pairStatus(started.pairingId);
            online();
            if (status.state === 'claimed') {
              await glasses.write(TOKEN_KEY, status.deviceToken);
              api.setToken(status.deviceToken);
              await connect(mySession);
              return;
            }
          } catch (error) {
            if (error instanceof ApiFailure && error.status === 410) {
              set({ pair: null });
              retry(0, begin);
              return;
            }
            offline();
          }
          retry(PAIR_POLL_MS, check);
        };
        retry(PAIR_POLL_MS, check);
      } catch {
        offline();
        retry(PAIR_POLL_MS * 2, begin);
      }
    };
    await begin();
  };

  const repair = async (): Promise<void> => {
    session += 1;
    if (pairTimer) clearTimeout(pairTimer);
    stopStream();
    api.setToken(null);
    await glasses.write(TOKEN_KEY, '').catch(() => false);
    await pair(session);
  };

  const revoked = (): void => {
    session += 1;
    stopStream();
    api.setToken(null);
    void glasses.write(TOKEN_KEY, '').catch(() => false);
    set({ phase: 'revoked', overlay: null, busy: null });
  };

  const refresh = async (): Promise<boolean> => {
    try {
      const snapshot = await api.state();
      set((s) => ({ ...applySnapshot(s, snapshot), phase: 'ready', offlineSince: null }));
      return true;
    } catch (error) {
      if (error instanceof ApiFailure && error.status === 401) revoked();
      else offline();
      return false;
    }
  };

  const connect = async (mySession: number): Promise<void> => {
    stopStream();
    set({ phase: 'ready', pair: null });
    for (let attempt = 0; !(await refresh()); attempt += 1) {
      if (stopped || mySession !== session) return;
      await new Promise((resolve) => setTimeout(resolve, Math.min(15_000, 1_000 * 2 ** attempt)));
    }
    if (stopped || mySession !== session) return;
    stream = open(api, {
      cursor: () => state.cursor,
      event: (event) => {
        if (event.type === 'device.revoked') revoked();
        else set((s) => applyEvent(s, event));
      },
      online,
      offline,
      unauthorized: revoked,
    });
  };

  /** Runs one action: freeze the screen, call, show what happened. */
  const run = async (label: string, call: () => Promise<ActResult>): Promise<void> => {
    const card = currentCard(state);
    set({ busy: { card: state.overlay ? null : card, label } });
    try {
      const result = await call();
      set({
        busy: null,
        offlineSince: null,
        overlay: {
          type: 'sent',
          result,
          until: now() + (result.ok ? SENT_MS : NOTICE_MS),
        },
      });
    } catch (error) {
      const failure = error instanceof ApiFailure ? error : null;
      if (failure?.status === 401) return revoked();
      set({ busy: null, overlay: null });
      // Without a reply the outcome is unknown; never claim it was not sent.
      if (!failure || failure.status === 0) {
        notice('NO ANSWER', ['Connection lost while sending.', 'Check Telegram before retrying.']);
      } else notice('NOT SENT', [failure.message]);
    } finally {
      void refresh();
    }
  };

  const quietly = async (call: () => Promise<void>, done: string): Promise<void> => {
    try {
      await call();
      notice(done, []);
    } catch (error) {
      if (error instanceof ApiFailure && error.status === 401) return revoked();
      notice('NOT DONE', ['Could not reach Aside. Try again.']);
    }
  };

  const startListening = async (cardId: string, countdown: boolean): Promise<void> => {
    if (recording || state.busy) return;
    recording = createRecording();
    set({
      overlay: { type: 'listening', cardId, startedAt: now(), level: 0, countdown },
    });
    const ok = await glasses.microphone(true).catch(() => false);
    if (!ok) {
      recording = null;
      notice('NO MICROPHONE', ['Allow the microphone for Aside in the Even app.']);
    }
  };

  const abandonRecording = async (): Promise<void> => {
    if (!recording) return;
    recording = null;
    await glasses.microphone(false).catch(() => false);
  };

  const finishListening = async (): Promise<void> => {
    const overlay = state.overlay;
    if (!recording || overlay?.type !== 'listening') return;
    const pcm = recording.take();
    recording = null;
    void glasses.microphone(false).catch(() => false);
    if (pcm.length < VOICE.minBytes) {
      notice('TOO SHORT', ['Hold while you speak, then release.']);
      return;
    }
    const { cardId } = overlay;
    set({ overlay: { type: 'transcribing', cardId } });
    try {
      const result = await api.voice(cardId, pcm);
      // The card may have been answered elsewhere while transcribing.
      if (state.overlay?.type === 'transcribing' && state.overlay.cardId === cardId) {
        set({ overlay: { type: 'voice', result } });
      }
    } catch (error) {
      if (error instanceof ApiFailure && error.status === 401) return revoked();
      const reason =
        error instanceof ApiFailure && error.status !== 0
          ? error.message
          : 'Could not reach Aside.';
      notice('NO REPLY DRAFTED', [reason]);
    }
  };

  const choose = (action: Action): void => {
    switch (action.type) {
      case 'none':
        return;
      case 'card': {
        // Rows that only inform, such as "Drafting replies...", do nothing.
        if (action.chipId === 'drafting' || action.chipId === 'sending') return;
        const progress = action.chipId === 'later' ? 'Saving for later...' : 'SENDING...';
        void run(progress, () => api.act(action.cardId, action.chipId, newId()));
        return;
      }
      case 'promise':
        void run('Working...', () => api.actPromise(action.promiseId, action.chipId, newId()));
        return;
      case 'voice.send':
        void run('SENDING...', () => api.act(action.cardId, action.chipId, newId()));
        return;
      case 'voice.again':
        void startListening(action.cardId, true);
        return;
      case 'voice.cancel':
        set({ overlay: null });
        return;
    }
  };

  const menu = (id: number): void => {
    if (id === MENU.repair) {
      void repair();
      return;
    }
    if (state.busy || state.phase !== 'ready') return;
    const card = currentCard(state);
    if (id === MENU.unsend) {
      void run('Unsending...', () => api.unsend());
    } else if (id === MENU.meeting) {
      const on = !state.status?.meeting.on;
      void quietly(() => api.meetingMode(on, 60), on ? 'MEETING ON 1h' : 'MEETING OFF 1h');
    } else if (!card) {
      return;
    } else if (id === MENU.markRead) {
      void quietly(() => api.markRead(card.id), 'MARKED READ');
    } else if (id === MENU.mute) {
      void quietly(() => api.mute(card.chatId, 60), 'MUTED 1h');
    } else if (id === MENU.vip) {
      void quietly(() => api.setVip(card.chatId, !card.vip), card.vip ? 'VIP REMOVED' : 'VIP');
    } else if (id === MENU.speak) {
      if (card.state === 'ready' || card.state === 'failed') {
        void startListening(card.id, true);
      } else notice('NOT YET', ['Wait for the replies to appear.']);
    }
  };

  /** A press on a page without a list. */
  const press = (): void => {
    if (state.phase === 'revoked') {
      void repair();
      return;
    }
    if (state.phase !== 'ready') return;
    const overlay = state.overlay;
    if (overlay?.type === 'listening') {
      void finishListening();
      return;
    }
    if (overlay?.type === 'sent' || overlay?.type === 'notice') {
      set({ overlay: null });
      return;
    }
    if (overlay?.type === 'digest') {
      set((s) => ({
        ...s,
        overlay: null,
        promiseFirst: s.promises.length > 0,
        currentId: s.currentId ?? s.queue[0]?.id ?? null,
      }));
      return;
    }
    if (state.offlineSince !== null) {
      void refresh();
      return;
    }
    const first = state.queue[0];
    if (!overlay && !state.currentId && first) set({ currentId: first.id });
  };

  const persist = (): void => {
    if (resumeTimer) clearTimeout(resumeTimer);
    resumeTimer = setTimeout(() => {
      void glasses
        .write(RESUME_KEY, JSON.stringify({ currentId: state.currentId }))
        .catch(() => false);
    }, 1_000);
  };

  const input = (event: Input): void => {
    switch (event.type) {
      case 'audio': {
        if (!recording) return;
        recording.push(event.pcm);
        if (recording.full()) void finishListening();
        return;
      }
      case 'select': {
        if (state.busy) return;
        const shown = renderer.shown();
        if (!shown || now() - shown.since < TAP_GUARD_MS) return;
        const action = shown.page.actions[event.index];
        if (action) choose(action);
        return;
      }
      case 'press':
        // A click reported as a system event on a list page is not a row choice.
        if (!renderer.shown()?.page.list) press();
        return;
      case 'double':
        void glasses.exitDialog().catch(() => false);
        return;
      case 'hold': {
        if (state.phase !== 'ready' || state.busy) return;
        const overlay = state.overlay;
        if (overlay?.type === 'voice') {
          void startListening(overlay.result.cardId, false);
          return;
        }
        if (overlay && overlay.type !== 'sent') return;
        const card = currentCard(state);
        if (card && (card.state === 'ready' || card.state === 'failed')) {
          void startListening(card.id, false);
        }
        return;
      }
      case 'release':
        if (state.overlay?.type === 'listening' && !state.overlay.countdown) {
          void finishListening();
        }
        return;
      case 'menu':
        menu(event.id);
        return;
      case 'foreground':
        if (state.phase === 'ready') void refresh();
        else draw();
        return;
      case 'background':
        persist();
        return;
      case 'exit':
        stop();
        return;
    }
  };

  const tick = (): void => {
    const overlay = state.overlay;
    if (overlay?.type === 'listening' && recording) {
      const elapsed = now() - overlay.startedAt;
      const limit = overlay.countdown ? COUNTDOWN_MS : VOICE.maxSeconds * 1000;
      if (elapsed >= limit) void finishListening();
      else set({ overlay: { ...overlay, level: recording.level() } });
      return;
    }
    if ((overlay?.type === 'sent' || overlay?.type === 'notice') && now() >= overlay.until) {
      set({ overlay: null });
      return;
    }
    // Ages, expiry countdowns and the unsend window follow the clock.
    draw();
  };

  const stop = (): void => {
    stopped = true;
    session += 1;
    if (ticker) clearInterval(ticker);
    if (pairTimer) clearTimeout(pairTimer);
    if (resumeTimer) clearTimeout(resumeTimer);
    stopStream();
    void abandonRecording();
  };

  return {
    async start() {
      draw();
      await renderer.idle();
      ticker = setInterval(tick, TICK_MS);
      const token = await glasses.read(TOKEN_KEY).catch(() => '');
      const resume = await glasses.read(RESUME_KEY).catch(() => '');
      if (resume) {
        try {
          const saved = JSON.parse(resume) as { currentId?: string | null };
          state = { ...state, currentId: saved.currentId ?? null };
        } catch {
          log('saved view state was unreadable and was ignored');
        }
      }
      if (token) {
        api.setToken(token);
        await connect(session);
      } else void pair(session);
    },
    input,
    state: () => state,
    stop,
    idle: () => renderer.idle(),
  };
}
