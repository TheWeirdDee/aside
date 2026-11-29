/** Timed work (PRD 17.3) and recovery after a restart. */
import { republishQueue } from './actions/chat.ts';
import type { AppContext } from './context.ts';
import { DAY, MINUTE } from './domain.ts';
import { renderPromise } from './engine/render.ts';
import { runEngine } from './engine/pipeline.ts';
import { describeError } from './log.ts';
import { inMeeting, publishCard, publishStatus, refreshStatus, timeStyle } from './views.ts';

const RETENTION = DAY;
const PURGE_EVERY = 10 * MINUTE;
const OLD = 7 * DAY;

/** FR-PROM-04: announce each due promise once. */
export function tickPromises(app: AppContext): void {
  for (const promise of app.activity.unnotifiedDue(app.now())) {
    const user = app.users.get(promise.userId);
    if (!user) continue;
    app.activity.setPromiseNotified(promise.id, app.now());
    app.bus.publish(user.id, 'promise.due', renderPromise(promise, timeStyle(app, user)));
    app.tasks.run('status', () => publishStatus(app, user.id));
  }
}

const lastLine = new Map<string, string>();

/** FR-MEET-04: push meeting changes to connected devices; surface held cards. */
export async function tickMeetings(app: AppContext): Promise<void> {
  for (const userId of app.bus.activeUsers()) {
    const before = app.users.get(userId);
    if (!before) continue;
    const was = inMeeting(before, app.now());
    const fresh = await refreshStatus(app, userId);
    if (!fresh) continue;
    const is = fresh.status.meeting.on;
    const key = `${app.config.origin}:${userId}`;
    if (was !== is) republishQueue(app, userId);
    // The wall clock changes the status even when the stored state does not.
    if (was !== is || lastLine.get(key) !== fresh.status.line) {
      lastLine.set(key, fresh.status.line);
      app.bus.publish(userId, 'status.update', fresh.status);
    }
  }
}

/** Re-surfaces cards set aside with "Later" (FR-ACT-02). */
export function tickLater(app: AppContext): void {
  const now = app.now();
  for (const card of app.cards.dueLater(now)) {
    if (!app.cards.transition(card.id, ['later'], 'ready', now)) continue;
    if (card.chips.length === 0) {
      app.cards.redraft(card.id, now);
      app.tasks.run('engine', () => runEngine(app, card.userId, card.id));
    }
    publishCard(app, card.userId, card.id);
    app.tasks.run('status', () => publishStatus(app, card.userId));
  }
}

/**
 * FR-PRIV-01. The cut-off is one interval early so no content outlives 24 hours
 * between runs.
 */
export function purge(app: AppContext): void {
  const now = app.now();
  const cutoff = now - RETENTION + PURGE_EVERY;
  const purged = app.cards.purgeContent(cutoff, now);
  app.activity.purge(cutoff, now - OLD);
  app.cards.deleteOld(now - OLD);
  app.auth.purge(now);
  app.db.pragma('wal_checkpoint(TRUNCATE)');
  if (purged > 0) app.log.info({ cards: purged }, 'content purged');
}

/** Anything interrupted by a restart gets an honest, safe state. */
export function recover(app: AppContext): void {
  const now = app.now();
  for (const card of app.cards.stuck(['sending'])) {
    app.cards.fail(
      card.id,
      {
        code: 'unknown_outcome',
        reason: 'Aside restarted while sending. Check the chat before sending again.',
        retryChipId: null,
      },
      now,
    );
    publishCard(app, card.userId, card.id);
  }
  for (const pending of app.activity.pendingActions()) {
    app.activity.finishAction(
      pending.userId,
      pending.clientActionId,
      {
        ok: false,
        kind: pending.kind,
        code: 'unknown_outcome',
        title: 'CHECK TELEGRAM',
        lines: ['Aside restarted while sending.'],
      },
      { done: now },
    );
  }
  purge(app);
  for (const card of app.cards.stuck(['drafting'])) {
    app.tasks.run('engine', () => runEngine(app, card.userId, card.id));
  }
}

export function startScheduler(app: AppContext): () => void {
  const every = (ms: number, name: string, job: () => unknown): NodeJS.Timeout => {
    let running = false;
    return setInterval(() => {
      if (running) return;
      running = true;
      void Promise.resolve()
        .then(job)
        .catch((error: unknown) =>
          app.log.error({ job: name, err: describeError(error) }, 'job failed'),
        )
        .finally(() => {
          running = false;
        });
    }, ms);
  };
  const timers = [
    every(15_000, 'promises', () => tickPromises(app)),
    every(30_000, 'meetings', () => tickMeetings(app)),
    every(30_000, 'later', () => tickLater(app)),
    every(PURGE_EVERY, 'purge', () => purge(app)),
  ];
  return () => timers.forEach(clearInterval);
}
