import { describe, expect, it } from 'vitest';
import { DEFAULT_PREFS, MINUTE, type CalendarContext, type Classification } from '../src/domain.ts';
import {
  formatClock,
  formatPair,
  formatTime,
  zoneAbbreviation,
  type TimeStyle,
} from '../src/engine/format.ts';
import { classifyHeuristically, extractTimes } from '../src/engine/heuristics.ts';
import { planReplies } from '../src/engine/plan.ts';
import {
  alternatives,
  isFree,
  mergeIntervals,
  nextFree,
  promiseDue,
  type SlotQuery,
} from '../src/engine/slots.ts';
import { dayDifference, fromLocal, toLocal } from '../src/engine/time.ts';
import { byQueueOrder, finalPriority, initialPriority } from '../src/engine/triage.ts';
import { acceptSuggestions, checkSuggestion } from '../src/engine/validate.ts';
import { at, NOW, TZ } from './helpers.ts';

const query = (over: Partial<SlotQuery> = {}): SlotQuery => ({
  now: NOW,
  tz: TZ,
  durationMins: 30,
  workDays: [1, 2, 3, 4, 5],
  workStart: '09:00',
  workEnd: '18:00',
  busy: [],
  ...over,
});

describe('slot engine (PRD 14.4)', () => {
  it('requires a five minute buffer around busy time', () => {
    const q = query({ busy: [{ start: at(15, 30), end: at(16) }] });
    expect(isFree(at(15), q)).toBe(false);
    expect(isFree(at(14, 45), q)).toBe(true);
    expect(isFree(at(16), q)).toBe(false);
    expect(isFree(at(16, 15), q)).toBe(true);
  });

  it('enforces the ten minute lead, working hours and work days', () => {
    expect(isFree(at(14, 10), query())).toBe(false);
    expect(isFree(at(14, 15), query())).toBe(true);
    expect(isFree(at(17, 30), query())).toBe(true);
    expect(isFree(at(17, 45), query())).toBe(false);
    expect(isFree(at(8, 45, 31), query())).toBe(false);
    // 5 December 2026 is a Saturday.
    expect(isFree(at(11, 0, 35), query())).toBe(false);
  });

  it('spaces offered times by at least one call and stops at the horizon', () => {
    expect(nextFree(at(15), 3, query())).toEqual([at(15), at(15, 30), at(16)]);
    const full = query({ busy: [{ start: NOW, end: NOW + 8 * 24 * 60 * MINUTE }] });
    expect(nextFree(NOW, 2, full)).toEqual([]);
  });

  it('never offers a time overlapping the call being accepted', () => {
    expect(alternatives(at(15), query(), null)).toEqual([at(15, 30), at(16)]);
    const long = query({ durationMins: 60 });
    expect(alternatives(at(15), long, null)[0]).toBe(at(16));
  });

  it('offers times after the current meeting', () => {
    const current = { title: null, start: at(14), end: at(14, 30) };
    expect(alternatives(null, query(), current)[0]).toBe(at(14, 45));
  });

  it('sets a promise just after the meeting, otherwise an hour out (FR-PROM-02)', () => {
    expect(promiseDue(NOW, { title: null, start: at(14), end: at(14, 30) })).toBe(at(14, 31));
    expect(promiseDue(at(14, 3), null)).toBe(at(15, 5));
  });

  it('merges touching and overlapping intervals', () => {
    expect(
      mergeIntervals([
        { start: 5, end: 8 },
        { start: 1, end: 3 },
        { start: 3, end: 6 },
        { start: 9, end: 9 },
      ]),
    ).toEqual([{ start: 1, end: 8 }]);
  });

  it('handles the London spring-forward day', () => {
    const tz = 'Europe/London';
    // 01:30 does not exist on 29 March 2026; it resolves after the gap.
    const gap = fromLocal(2026, 3, 29, 1, 30, tz);
    expect(toLocal(gap, tz)).toMatchObject({ day: 29, hour: 2, minute: 30 });
    const q = query({ now: Date.UTC(2026, 2, 28, 12), tz, workDays: [0, 1] });
    const nine = fromLocal(2026, 3, 29, 9, 0, tz);
    expect(nine).toBe(Date.UTC(2026, 2, 29, 8, 0));
    expect(isFree(nine, q)).toBe(true);
  });

  it('handles the New York fall-back day', () => {
    const tz = 'America/New_York';
    expect(fromLocal(2026, 11, 1, 9, 0, tz)).toBe(Date.UTC(2026, 10, 1, 14, 0));
    expect(fromLocal(2026, 10, 31, 9, 0, tz)).toBe(Date.UTC(2026, 9, 31, 13, 0));
    expect(
      dayDifference(fromLocal(2026, 10, 31, 23, 0, tz), fromLocal(2026, 11, 2, 0, 30, tz), tz),
    ).toBe(2);
  });
});

describe('time wording (PRD 14.8)', () => {
  const style: TimeStyle = { tz: TZ, clock: '12h', now: NOW };
  it('formats 12 and 24 hour clocks', () => {
    expect(formatClock(at(15), style)).toBe('3pm');
    expect(formatClock(at(15, 30), style)).toBe('3:30pm');
    expect(formatClock(at(0), style)).toBe('12am');
    expect(formatClock(at(9, 5), { tz: TZ, clock: '24h' })).toBe('09:05');
  });
  it('prefixes later days', () => {
    expect(formatTime(at(15, 0, 31), style)).toBe('tomorrow 3pm');
    expect(formatTime(at(15, 0, 33), style)).toBe('Thu 3pm');
    expect(formatTime(at(15, 0, 40), style)).toBe('Thu 10 Dec 3pm');
    expect(formatPair(at(15, 0, 31), at(16, 0, 31), style)).toEqual(['tomorrow 3pm', '4pm']);
  });
  it('names the zone', () => {
    expect(zoneAbbreviation(NOW, TZ)).toBe('WAT');
    expect(zoneAbbreviation(Date.UTC(2026, 6, 1), 'Europe/London')).toBe('BST');
  });
});

describe('deterministic classifier', () => {
  const read = (text: string): Classification => classifyHeuristically(text, NOW, TZ);
  it('reads the hero message', () => {
    expect(read('can we jump on a call at 3?')).toMatchObject({
      intent: 'schedule_request',
      proposedTimes: [at(15)],
    });
  });
  it('reads times with and without a meridiem', () => {
    expect(extractTimes('free at 4:30pm?', NOW, TZ)).toEqual([at(16, 30)]);
    expect(extractTimes('call at 16:00', NOW, TZ)).toEqual([at(16)]);
    expect(extractTimes('tomorrow at 9 works?', NOW, TZ)).toEqual([at(9, 0, 31)]);
  });
  it('does not invent a time from other numbers or vague wording', () => {
    expect(extractTimes('we have 3 people', NOW, TZ)).toEqual([]);
    expect(extractTimes('meet at 5 of them', NOW, TZ)).toEqual([]);
    expect(extractTimes('can we talk later today?', NOW, TZ)).toEqual([]);
    expect(extractTimes('call at 3 next week', NOW, TZ)).toEqual([]);
  });
  it.each([
    ['did you see the contract?', 'info_request'],
    ['are you free at 4?', 'availability_question'],
    ['where are you?', 'eta_status'],
    ['is the deck final?', 'yes_no_question'],
    ['hello', 'greeting'],
    ['FYI the deck is uploaded', 'fyi'],
    ['the weather is odd', 'other'],
  ])('labels "%s" as %s', (text, intent) => {
    expect(read(text).intent).toBe(intent);
  });
});

describe('triage (FR-TRI-01, FR-TRI-02)', () => {
  it('ranks urgency, VIPs and small talk', () => {
    expect(initialPriority({ text: 'this is urgent', vip: false, sticker: false })).toBe('high');
    expect(initialPriority({ text: 'ok', vip: false, sticker: false })).toBe('low');
    expect(initialPriority({ text: 'ok', vip: true, sticker: false })).toBe('high');
    expect(finalPriority('normal', false, { intent: 'fyi', urgency: 'normal' })).toBe('low');
    expect(finalPriority('normal', false, { intent: 'fyi', urgency: 'high' })).toBe('high');
    expect(finalPriority('normal', false, { intent: 'other', urgency: 'normal' })).toBe('normal');
  });
  it('orders high first, then oldest', () => {
    const queue = [
      { priority: 'low' as const, receivedAt: 1 },
      { priority: 'normal' as const, receivedAt: 3 },
      { priority: 'high' as const, receivedAt: 4 },
      { priority: 'normal' as const, receivedAt: 2 },
    ];
    expect(queue.sort(byQueueOrder).map((c) => c.receivedAt)).toEqual([4, 2, 3, 1]);
  });
});

describe('plan matrix (PRD 14.5)', () => {
  const calendar: CalendarContext = {
    tz: TZ,
    now: NOW,
    busy: [{ start: at(14), end: at(14, 30) }],
    current: { title: 'Partner call', start: at(14), end: at(14, 30) },
  };
  const plan = (
    intent: Classification['intent'],
    proposed: number[] = [],
    over: Partial<CalendarContext> | null = {},
    suggestions: string[] = [],
  ) =>
    planReplies({
      classification: {
        intent,
        proposedTimes: proposed,
        durationMins: null,
        urgency: 'normal',
        language: 'en',
        suggestions,
        source: 'llm',
      },
      calendar: over === null ? null : { ...calendar, ...over },
      prefs: DEFAULT_PREFS,
      tz: TZ,
      now: NOW,
      revision: 1,
    });
  const kinds = (chips: ReturnType<typeof plan>) => chips.map((c) => c.kind);

  it('offers booking when the proposed time is free', () => {
    const chips = plan('schedule_request', [at(15)]);
    expect(kinds(chips)).toEqual(['accept_book', 'counter', 'defer_promise']);
    expect(chips[0]).toMatchObject({
      id: 'r1c1',
      label: 'Yes, 3pm works - send Meet link',
      text: "Yes, 3pm works (WAT). Here's the link: {{MEET_LINK}}",
      effect: { type: 'book', start: at(15), end: at(15, 30) },
    });
    expect(chips[2]?.label).toBe('In a call - reply at 2:31pm');
  });

  it('counters, and never offers booking, when the time is busy', () => {
    const busy = [...calendar.busy, { start: at(15), end: at(15, 30) }];
    const chips = plan('schedule_request', [at(15)], { busy });
    expect(kinds(chips)).toEqual(['counter', 'counter', 'defer_promise']);
    expect(chips[0]?.text).toBe("I can't do 3pm. Would 3:45pm or 4:15pm (WAT) work?");
  });

  it('offers times and a status when none was proposed', () => {
    expect(kinds(plan('schedule_request'))).toEqual(['counter', 'status', 'defer_promise']);
  });

  it('answers availability from the calendar', () => {
    expect(plan('availability_question', [at(16)])[0]?.text).toBe("Yes, I'm free at 4pm (WAT).");
    const busy = [{ start: at(16), end: at(17) }];
    expect(plan('availability_question', [at(16)], { busy })[0]?.label).toMatch(/^No, busy then/);
  });

  it.each([
    ['eta_status', ['status', 'defer_promise', 'ack']],
    ['yes_no_question', ['yes', 'no', 'defer_promise']],
    ['info_request', ['defer_promise', 'ack', 'yes']],
    ['fyi', ['ack', 'defer_promise']],
    ['greeting', ['ack', 'defer_promise']],
    ['other', ['defer_promise', 'ack', 'yes']],
  ] as const)('plans %s', (intent, expected) => {
    expect(kinds(plan(intent))).toEqual(expected);
  });

  it('states no availability at all without a calendar', () => {
    const chips = plan('schedule_request', [at(15)], null);
    expect(kinds(chips)).toEqual(['defer_promise', 'ack']);
    expect(chips[0]?.effect).toMatchObject({ type: 'promise', reminder: false });
  });

  it('puts drafts written for the message in place of generic replies', () => {
    const drafts = ['Could be. Let me check.', 'What makes you think so?'];
    const chips = plan('other', [], {}, drafts);
    expect(kinds(chips)).toEqual(['suggested', 'suggested', 'defer_promise']);
    // What is shown is exactly what is sent.
    for (const chip of chips.slice(0, 2)) expect(chip.label).toBe(chip.text);
    expect(kinds(plan('eta_status', [], {}, drafts))).toEqual([
      'status',
      'suggested',
      'defer_promise',
    ]);
    expect(kinds(plan('info_request', [], null, drafts))).toEqual([
      'suggested',
      'suggested',
      'defer_promise',
    ]);
  });

  it('answers questions about time only with facts code computed', () => {
    const drafts = ['Sure, sounds good.'];
    expect(kinds(plan('schedule_request', [at(15)], {}, drafts))).toEqual([
      'accept_book',
      'counter',
      'defer_promise',
    ]);
    expect(kinds(plan('availability_question', [at(16)], {}, drafts))).not.toContain('suggested');
  });

  it('keeps every label within the list limits', () => {
    for (const chip of plan('schedule_request', [at(15, 45, 33)])) {
      expect(new TextEncoder().encode(chip.label).length).toBeLessThanOrEqual(60);
    }
  });
});

describe('drafted replies (P2)', () => {
  it('accepts short replies the glasses can show exactly', () => {
    for (const ok of ['Could be. Let me check.', 'Sounds good, thank you.', "I'll take a look."]) {
      expect(checkSuggestion(ok), ok).toBeNull();
    }
  });

  it.each([
    ['See www.evil.example', 'link'],
    ['Message @someone', 'link'],
    ['Meet at 5', 'number'],
    ['Fine, tomorrow then', 'date'],
    ['I will pay it', 'sensitive'],
    ['Here is the password', 'sensitive'],
    ['Great 👍', 'unshowable'],
    ['This reply is far too long to be read in one short row', 'does_not_fit'],
    ['  ', 'empty'],
  ])('rejects "%s"', (text, reason) => {
    expect(checkSuggestion(text)).toBe(reason);
  });

  it('keeps at most two distinct drafts and straightens quotes', () => {
    expect(
      acceptSuggestions(['It\u2019s fine', "it's fine", 'Call 911', 'Noted', 'Extra']),
    ).toEqual(["It's fine", 'Noted']);
  });
});
