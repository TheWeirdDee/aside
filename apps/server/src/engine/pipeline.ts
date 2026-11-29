/**
 * Drafting a card (PRD 14.1): classify and read the calendar in parallel, plan in
 * code, word with the model, validate. A deadline guarantees replies appear.
 */
import { userTimeZone, type AppContext } from '../context.ts';
import type { CalendarContext, Classification, PlannedChip } from '../domain.ts';
import { describeError } from '../log.ts';
import { publishCard, publishStatus, readCalendar } from '../views.ts';
import { classifyWithModel } from './classify.ts';
import { classifyHeuristically } from './heuristics.ts';
import { planReplies } from './plan.ts';
import { finalPriority } from './triage.ts';

/** The message is already on the glasses; replies appear by now at the latest. */
export const ENGINE_DEADLINE = 4_500;
export const CALENDAR_TIMEOUT = 2_000;

function within<T>(promise: Promise<T>, ms: number, fallback: T): Promise<T> {
  return new Promise((resolve) => {
    const timer = setTimeout(() => resolve(fallback), ms);
    void promise.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      () => {
        clearTimeout(timer);
        resolve(fallback);
      },
    );
  });
}

/** Replans a ready card because something its replies state is no longer right. */
export function redraftCard(app: AppContext, userId: number, cardId: string): void {
  app.cards.redraft(cardId, app.now());
  publishCard(app, userId, cardId);
  app.tasks.run('engine', () => runEngine(app, userId, cardId));
}

/** After a change of time zone, preferences or calendar. */
export function redraftReadyCards(app: AppContext, userId: number): void {
  for (const card of app.cards.open(userId)) {
    if (card.state === 'ready') redraftCard(app, userId, card.id);
  }
}

export async function runEngine(app: AppContext, userId: number, cardId: string): Promise<void> {
  const card = app.cards.get(userId, cardId);
  const user = app.users.get(userId);
  if (!card || !user || card.state !== 'drafting' || card.text === null) return;

  const started = app.now();
  const { revision, text } = card;
  const tz = userTimeZone(app, user);
  const vip = app.cards.chat(userId, card.chatId)?.vip ?? false;
  const log = app.log.child({ cardId, revision });
  const heuristic = (zone: string): Classification =>
    classifyHeuristically(text.split('\n').at(-1) ?? text, started, zone);

  const finish = (
    classification: Classification,
    calendar: CalendarContext | null,
    chips: PlannedChip[],
    source: 'llm' | 'template',
  ): void => {
    const connection = app.users.connection(card.connectionId);
    const applied = app.cards.applyPlan(
      cardId,
      revision,
      {
        chips,
        source,
        intent: classification.intent,
        priority: finalPriority(card.priority, vip, classification),
        state: connection?.enabled && connection.canReply ? 'ready' : 'readonly',
      },
      app.now(),
    );
    if (!applied) return;
    log.info(
      {
        ms: app.now() - started,
        intent: classification.intent,
        classifier: classification.source,
        source,
        calendar: calendar !== null,
      },
      'card.ready',
    );
    publishCard(app, userId, cardId);
    app.tasks.run('status', () => publishStatus(app, userId));
  };

  const plan = (c: Classification, calendar: CalendarContext | null): PlannedChip[] =>
    planReplies({
      classification: c,
      calendar,
      prefs: user.prefs,
      tz,
      now: app.now(),
      revision,
    });

  let seenCalendar: CalendarContext | null = null;
  const calendarPromise = within(readCalendar(app, user), CALENDAR_TIMEOUT, null).then((value) => {
    seenCalendar = value;
    if (value) app.users.setMeetingEnd(userId, value.current?.end ?? null);
    return value;
  });

  const deadline = setTimeout(() => {
    const fallback = heuristic(seenCalendar?.tz ?? tz);
    log.warn('engine deadline reached, using templates');
    finish(fallback, seenCalendar, plan(fallback, seenCalendar), 'template');
  }, ENGINE_DEADLINE);

  try {
    const classifyPromise = (async (): Promise<Classification> => {
      // "At 3" means 3 in the user's zone; if that is not yet known, ask the calendar.
      const known = user.prefs.tzOverride ?? app.users.google(userId)?.calendarTz;
      const zone = known ?? (await calendarPromise)?.tz ?? tz;
      if (!app.llm) return heuristic(zone);
      try {
        return await classifyWithModel(app.llm, {
          userId,
          messages: text.split('\n'),
          now: started,
          tz: zone,
        });
      } catch (error) {
        log.warn({ err: describeError(error) }, 'classifier unavailable');
        return heuristic(zone);
      }
    })();
    const [classification, calendar] = await Promise.all([classifyPromise, calendarPromise]);
    const chips = plan(classification, calendar);
    const drafted = chips.some((c) => c.kind === 'suggested');
    finish(classification, calendar, chips, drafted ? 'llm' : 'template');
  } finally {
    clearTimeout(deadline);
  }
}
