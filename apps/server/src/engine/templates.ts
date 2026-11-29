/** Reply templates (PRD 14.7). Labels are always built here, never by the model. */
import { MEET_TOKEN } from '../domain.ts';

export type Template =
  | { name: 'accept_book'; t: string }
  | { name: 'counter_busy'; p: string; a1: string; a2: string }
  | { name: 'counter_offer'; a1: string; a2: string }
  | { name: 'counter_one'; a1: string }
  | { name: 'decline_offer'; p: string; a1: string }
  | { name: 'defer'; due: string; inMeeting: boolean }
  | { name: 'status_meeting'; end: string }
  | { name: 'status_free' }
  | { name: 'yes' }
  | { name: 'yes_time'; p: string }
  | { name: 'yes_sending' }
  | { name: 'no' }
  | { name: 'ack' };

export interface Rendered {
  label: string;
  text: string;
  /** Strings any rewrite of the text must still contain. */
  required: string[];
}

/** `zone` is "" or " (WAT)" depending on the user's preference. */
export function renderTemplate(t: Template, zone: string): Rendered {
  switch (t.name) {
    case 'accept_book':
      return {
        label: `Yes, ${t.t} works - send Meet link`,
        text: `Yes, ${t.t} works${zone}. Here's the link: ${MEET_TOKEN}`,
        required: [t.t, MEET_TOKEN],
      };
    case 'counter_busy':
      return {
        label: `Busy then - offer ${t.a1} or ${t.a2}`,
        text: `I can't do ${t.p}. Would ${t.a1} or ${t.a2}${zone} work?`,
        required: [t.a1, t.a2],
      };
    case 'counter_offer':
      return {
        label: `Offer ${t.a1} or ${t.a2}`,
        text: `I can do ${t.a1} or ${t.a2}${zone}. Which works for you?`,
        required: [t.a1, t.a2],
      };
    case 'counter_one':
      return {
        label: `Offer ${t.a1} instead`,
        text: `Could we do ${t.a1}${zone} instead?`,
        required: [t.a1],
      };
    case 'decline_offer':
      return {
        label: `No, busy then - offer ${t.a1}`,
        text: `Sorry, I'm not free at ${t.p}. Could we do ${t.a1}${zone} instead?`,
        required: [t.a1],
      };
    case 'defer':
      return t.inMeeting
        ? {
            label: `In a call - reply at ${t.due}`,
            text: `In a call right now, I'll get back to you at ${t.due}${zone}.`,
            required: [t.due],
          }
        : {
            label: `Busy - reply at ${t.due}`,
            text: `Tied up at the moment, I'll get back to you at ${t.due}${zone}.`,
            required: [t.due],
          };
    case 'status_meeting':
      return {
        label: `In a call till ${t.end}`,
        text: `In a call till ${t.end}${zone}.`,
        required: [t.end],
      };
    case 'status_free':
      return { label: 'Free now', text: 'Free now.', required: [] };
    case 'yes':
      return { label: 'Yes', text: 'Yes.', required: [] };
    case 'yes_time':
      return {
        label: `Yes, free at ${t.p}`,
        text: `Yes, I'm free at ${t.p}${zone}.`,
        required: [t.p],
      };
    case 'yes_sending':
      return { label: 'Yes, sending shortly', text: 'Yes, sending it shortly.', required: [] };
    case 'no':
      return { label: 'No', text: 'No, sorry.', required: [] };
    case 'ack':
      return { label: 'Got it', text: 'Got it, thanks.', required: [] };
  }
}
