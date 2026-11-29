/** Long polling for local development, where Telegram cannot reach a webhook. */
import { GrammyError, type Api } from 'grammy';
import { createApi } from './port.ts';
import type { AppContext } from '../context.ts';
import { describeError } from '../log.ts';
import { ALLOWED_UPDATES, processUpdate } from './updates.ts';

const POLL_SECONDS = 25;
const MAX_ATTEMPTS = 3;

/** The client must outlast the long poll, or every quiet poll fails as a network error. */
export function createPollingApi(token: string): Api {
  return createApi(token, POLL_SECONDS + 15);
}

export interface Poller {
  stop(): Promise<void>;
  readonly healthy: boolean;
}

export function startPolling(app: AppContext, api: Api): Poller {
  const abort = new AbortController();
  let healthy = false;
  let offset = 0;
  const failures = new Map<number, number>();
  const pause = (ms: number): Promise<void> =>
    new Promise((resolve) => {
      const timer = setTimeout(resolve, ms);
      abort.signal.addEventListener('abort', () => {
        clearTimeout(timer);
        resolve();
      });
    });

  const loop = async (): Promise<void> => {
    let backoff = 1_000;
    while (!abort.signal.aborted) {
      try {
        const updates = await api.getUpdates(
          {
            offset,
            // The first request returns at once, so readiness is known immediately.
            timeout: healthy ? POLL_SECONDS : 0,
            allowed_updates: [...ALLOWED_UPDATES],
          },
          // grammY's signal type predates the DOM AbortSignal; the objects are compatible.
          abort.signal as unknown as Parameters<Api['getUpdates']>[1],
        );
        healthy = true;
        backoff = 1_000;
        for (const update of updates) {
          try {
            await processUpdate(app, update);
          } catch (error) {
            const attempts = (failures.get(update.update_id) ?? 0) + 1;
            failures.set(update.update_id, attempts);
            app.log.error(
              { updateId: update.update_id, attempts, err: describeError(error) },
              'update failed',
            );
            // Stop here so the update is fetched again, unless it keeps failing.
            if (attempts < MAX_ATTEMPTS) {
              await pause(1_000);
              break;
            }
          }
          failures.delete(update.update_id);
          offset = update.update_id + 1;
        }
      } catch (error) {
        if (abort.signal.aborted) break;
        healthy = false;
        const conflict = error instanceof GrammyError && error.error_code === 409;
        app.log.warn(
          { err: describeError(error) },
          conflict
            ? 'another process or a webhook is receiving updates for this bot'
            : 'polling failed',
        );
        await pause(backoff);
        backoff = Math.min(backoff * 2, 15_000);
      }
    }
  };

  const running = loop();
  return {
    async stop() {
      abort.abort();
      await running;
    },
    get healthy() {
      return healthy;
    },
  };
}
