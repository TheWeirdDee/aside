/**
 * Push delivery (PRD 13). Events are persisted first, so a reconnecting device
 * resumes from its cursor; listeners are only a wake-up signal.
 */
import type { PushEventData, PushEventType } from '@aside/shared';
import type { activityRepo, StoredPush } from '../db/activity.ts';

export interface Bus {
  publish<T extends PushEventType>(userId: number, type: T, data: PushEventData<T>): void;
  after(userId: number, cursor: number): StoredPush[];
  subscribe(userId: number, wake: () => void): () => void;
  /** Users with at least one live stream or poll. */
  activeUsers(): number[];
  /** Wakes every listener so streams can close during shutdown. */
  close(): void;
  readonly closed: boolean;
}

export function createBus(activity: ReturnType<typeof activityRepo>, now: () => number): Bus {
  const listeners = new Map<number, Set<() => void>>();
  let closed = false;
  const wake = (userId: number): void => {
    for (const listener of listeners.get(userId) ?? []) listener();
  };
  return {
    publish(userId, type, data) {
      activity.addPush(userId, type, data, now());
      wake(userId);
    },
    after: (userId, cursor) => activity.pushesAfter(userId, cursor),
    subscribe(userId, listener) {
      const set = listeners.get(userId) ?? new Set();
      set.add(listener);
      listeners.set(userId, set);
      return () => {
        set.delete(listener);
        if (set.size === 0) listeners.delete(userId);
      };
    },
    activeUsers: () => [...listeners.keys()],
    close() {
      closed = true;
      for (const userId of listeners.keys()) wake(userId);
    },
    get closed() {
      return closed;
    },
  };
}
