/**
 * The plan matrix (PRD 14.5): code decides which replies exist, which facts they
 * carry and what each one does. Nothing here talks to a network.
 */
import { fitListLabel, type ChipKind } from '@aside/shared';
import {
  MINUTE,
  type CalendarContext,
  type ChipEffect,
  type Classification,
  type PlannedChip,
  type Prefs,
} from '../domain.ts';
import { formatClock, formatPair, formatTime, zoneAbbreviation, type TimeStyle } from './format.ts';
import { alternatives, isFree, promiseDue, type SlotQuery } from './slots.ts';
import { renderTemplate, type Template } from './templates.ts';

export interface PlanInput {
  classification: Classification;
  /** Null when the calendar is disconnected or unreachable. */
  calendar: CalendarContext | null;
  prefs: Prefs;
  /** Time zone used for wording when there is no calendar. */
  tz: string;
  now: number;
  revision: number;
}

type Choice = { kind: ChipKind; effect: ChipEffect } & (
  | { template: Template }
  /** A model draft, shown and sent word for word. */
  | { draft: string }
);

export function planReplies(input: PlanInput): PlannedChip[] {
  const { classification, calendar, prefs, now } = input;
  const tz = calendar?.tz ?? input.tz;
  const style: TimeStyle = { tz, clock: prefs.clock, now };
  const current = calendar?.current && calendar.current.end > now ? calendar.current : null;
  const duration = classification.durationMins ?? prefs.defaultCallMins;

  const ack: Choice = { kind: 'ack', template: { name: 'ack' }, effect: { type: 'none' } };
  const no: Choice = { kind: 'no', template: { name: 'no' }, effect: { type: 'none' } };
  const yes: Choice = { kind: 'yes', template: { name: 'yes' }, effect: { type: 'none' } };

  const dueAt = promiseDue(now, current);
  const defer: Choice = {
    kind: 'defer_promise',
    template: { name: 'defer', due: formatTime(dueAt, style), inMeeting: current !== null },
    effect: { type: 'promise', dueAt, reminder: calendar !== null },
  };

  let choices: Choice[];
  if (!calendar) {
    // No calendar: never state availability (PRD 14.5 closing rule).
    choices = classification.intent === 'yes_no_question' ? [yes, no, defer] : [defer, ack];
  } else {
    const query: SlotQuery = {
      now,
      tz,
      durationMins: duration,
      workDays: prefs.workDays,
      workStart: prefs.workStart,
      workEnd: prefs.workEnd,
      busy: calendar.busy,
    };
    const proposed = classification.proposedTimes[0] ?? null;
    const proposedFree = proposed !== null && isFree(proposed, query);
    const [a1, a2] = alternatives(proposed, query, current);

    const offer = (times: number[], template: Template): Choice => ({
      kind: 'counter',
      template,
      effect: { type: 'offer', times, durationMins: duration },
    });
    const pair = (name: 'counter_offer' | 'counter_busy'): Choice | null => {
      if (a1 === undefined) return null;
      if (a2 === undefined) return offer([a1], { name: 'counter_one', a1: formatTime(a1, style) });
      const [first, second] = formatPair(a1, a2, style);
      const template: Template =
        name === 'counter_busy' && proposed !== null
          ? { name, p: formatTime(proposed, style), a1: first, a2: second }
          : { name: 'counter_offer', a1: first, a2: second };
      return offer([a1, a2], template);
    };
    const single =
      a1 === undefined ? null : offer([a1], { name: 'counter_one', a1: formatTime(a1, style) });
    const status: Choice = {
      kind: 'status',
      template: current
        ? { name: 'status_meeting', end: formatClock(current.end, style) }
        : { name: 'status_free' },
      effect: { type: 'status', busyUntil: current?.end ?? null },
    };

    const compact = (list: Array<Choice | null>): Choice[] =>
      list.filter((c): c is Choice => c !== null);

    switch (classification.intent) {
      case 'schedule_request':
        if (proposed !== null && proposedFree) {
          const end = proposed + duration * MINUTE;
          const book: Choice = {
            kind: 'accept_book',
            template: { name: 'accept_book', t: formatTime(proposed, style) },
            effect: { type: 'book', start: proposed, end },
          };
          choices = compact([book, pair('counter_offer'), defer]);
        } else if (proposed !== null) {
          choices = compact([pair('counter_busy'), a2 === undefined ? null : single, defer]);
        } else {
          choices = compact([pair('counter_offer'), status, defer]);
        }
        break;
      case 'availability_question':
        if (proposed === null) {
          choices = compact([pair('counter_offer'), status, defer]);
        } else {
          const first: Choice | null = proposedFree
            ? {
                kind: 'yes',
                template: { name: 'yes_time', p: formatTime(proposed, style) },
                effect: { type: 'offer', times: [proposed], durationMins: duration },
              }
            : a1 === undefined
              ? null
              : offer([a1], {
                  name: 'decline_offer',
                  p: formatTime(proposed, style),
                  a1: formatTime(a1, style),
                });
          choices = compact([first, pair('counter_offer'), defer]);
        }
        break;
      case 'eta_status':
        choices = [status, defer, ack];
        break;
      case 'yes_no_question':
        choices = [yes, no, defer];
        break;
      case 'info_request': {
        const sendingDue = now + 15 * MINUTE;
        choices = [
          defer,
          ack,
          {
            kind: 'yes',
            template: { name: 'yes_sending' },
            effect: { type: 'promise', dueAt: sendingDue, reminder: true },
          },
        ];
        break;
      }
      case 'fyi':
      case 'greeting':
        choices = [ack, defer];
        break;
      case 'other':
        choices = [defer, ack, yes];
        break;
    }
    // A fully booked week removes the offers; keep two ways to answer.
    if (choices.length < 2) choices.push(ack);
  }

  const zone = prefs.showTzInReplies ? ` (${zoneAbbreviation(now, tz)})` : '';
  return withDrafts(choices, classification)
    .slice(0, 3)
    .map((choice, index) => {
      const rendered =
        'draft' in choice
          ? { label: choice.draft, text: choice.draft }
          : renderTemplate(choice.template, zone);
      return {
        id: `r${input.revision}c${index + 1}`,
        kind: choice.kind,
        label: fitListLabel(rendered.label),
        text: rendered.text,
        effect: choice.effect,
      };
    });
}

/**
 * Where a reply needs no calendar fact, drafts written for this message replace
 * "Yes", "No" and "Got it". Questions about time keep the replies code computed.
 */
function withDrafts(choices: Choice[], classification: Classification): Choice[] {
  const { intent, suggestions } = classification;
  if (suggestions.length === 0) return choices;
  if (intent === 'schedule_request' || intent === 'availability_question') return choices;
  const drafts: Choice[] = suggestions.map((draft) => ({
    kind: 'suggested',
    draft,
    effect: { type: 'none' },
  }));
  const status = choices.find((c) => c.kind === 'status');
  const defer = choices.filter((c) => c.kind === 'defer_promise');
  const spare = choices.filter((c) => c.kind === 'ack');
  const lead = intent === 'eta_status' && status ? [status, ...drafts.slice(0, 1)] : drafts;
  return [...lead, ...defer, ...spare];
}
