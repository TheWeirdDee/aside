/**
 * Applies pages to the glasses. A list cannot change in place, so a rebuild (a
 * brief flicker) happens only when layout, rows or menu change; otherwise text
 * is updated without redrawing.
 */
import type { Glasses } from './bridge.ts';
import type { Page } from './pages.ts';

const RETRY_MS = 300;
/** How long draws must keep failing before the page is taken to be gone. */
export const RECOVER_AFTER = 5_000;

export function layoutSignature(page: Page): string {
  return JSON.stringify([
    page.texts.map((t) => [t.id, t.y, t.height, t.padding, t.color, t.capture]),
    page.list,
    page.actions,
    page.menu,
  ]);
}

export interface Renderer {
  render(page: Page): Promise<void>;
  /** The page actually on the glasses; taps are resolved against this one. */
  shown(): { page: Page; since: number } | null;
  idle(): Promise<void>;
}

export function createRenderer(
  glasses: Glasses,
  options: { now: () => number; onError: (error: unknown) => void },
): Renderer {
  let created = false;
  let shown: { page: Page; since: number } | null = null;
  let next: Page | null = null;
  let running: Promise<void> | null = null;

  /** When drawing started to fail; null while it works. */
  let failingSince: number | null = null;

  const start = async (page: Page): Promise<boolean> => {
    created = await glasses.create(page);
    // A reloaded WebView finds the startup page already there.
    if (!created) created = await glasses.rebuild(page);
    return created;
  };

  const redraw = async (page: Page): Promise<boolean> => {
    if (!created) return start(page);
    if (await glasses.rebuild(page)) return true;
    await new Promise((resolve) => setTimeout(resolve, RETRY_MS));
    if (await glasses.rebuild(page)) return true;
    // The page was closed under us (the exit dialog can do this): open it again.
    // The wait leaves a dialog that is still being read alone.
    const gone = failingSince !== null && options.now() - failingSince >= RECOVER_AFTER;
    return gone ? start(page) : false;
  };

  /** Forget the page, so no tap is resolved against it and it is drawn again. */
  const lost = (): void => {
    shown = null;
    failingSince ??= options.now();
  };

  const apply = async (page: Page): Promise<void> => {
    const previous = shown;
    if (previous && layoutSignature(previous.page) === layoutSignature(page)) {
      for (const block of page.texts) {
        const old = previous.page.texts.find((t) => t.id === block.id);
        if (old?.content !== block.content && !(await glasses.updateText(block))) return lost();
      }
      shown = { page, since: previous.since };
      return;
    }
    if (await redraw(page)) {
      failingSince = null;
      shown = { page, since: options.now() };
    } else {
      lost();
      options.onError(new Error('page was rejected by the glasses'));
    }
  };

  const drain = async (): Promise<void> => {
    while (next) {
      // Only the newest page matters if several arrived while drawing.
      const page = next;
      next = null;
      try {
        await apply(page);
      } catch (error) {
        options.onError(error);
      }
    }
  };

  const render = (page: Page): Promise<void> => {
    next = page;
    running ??= drain().finally(() => {
      running = null;
    });
    return running;
  };

  return {
    render,
    shown: () => shown,
    idle: async () => {
      while (running) await running;
    },
  };
}
