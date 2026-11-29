/**
 * Reply wording (PRD 14.6). The writer deliberately never sees the sender's
 * message, so nothing a sender types can steer the text sent in the user's name.
 */
import { z } from 'zod';
import type { LlmPort } from '../llm/claude.ts';
import type { DraftChip } from './plan.ts';
import { validateReply, type Rejection } from './validate.ts';

export const WRITE_TIMEOUT = 1_800;

const SYSTEM = `You reword short Telegram replies that a busy person sends with one tap, as themselves.
For each reply you get an id, a kind, a draft and the facts it must keep.
Write each reply in the requested language unless you cannot do it well, then English.
Match a friendly, brief, professional tone: no emojis, no exclamation marks, no sign-offs, no apologies unless the kind is "no".
Keep the meaning of the draft exactly. Copy every required fact character for character.
Never add times, dates, links, places, promises, requests or any detail that is not in the draft.
Where a draft contains {{MEET_LINK}}, keep that token exactly once.`;

const SCHEMA = {
  type: 'object',
  additionalProperties: false,
  required: ['replies'],
  properties: {
    replies: {
      type: 'array',
      items: {
        type: 'object',
        additionalProperties: false,
        required: ['id', 'text'],
        properties: { id: { type: 'string' }, text: { type: 'string' } },
      },
    },
  },
};

const output = z.object({ replies: z.array(z.object({ id: z.string(), text: z.string() })) });

export interface Wording {
  chips: DraftChip[];
  source: 'llm' | 'template';
  rejected: Rejection[];
}

export async function wordReplies(
  llm: LlmPort,
  request: { userId: number; language: string; chips: DraftChip[] },
): Promise<Wording> {
  const raw = await llm.json({
    userId: request.userId,
    system: SYSTEM,
    input: JSON.stringify({
      language: request.language,
      replies: request.chips.map((c) => ({
        id: c.id,
        kind: c.kind,
        draft: c.text,
        required_facts: c.required,
      })),
    }),
    schema: SCHEMA,
    maxTokens: 600,
    timeoutMs: WRITE_TIMEOUT,
  });
  const written = new Map(output.parse(raw).replies.map((r) => [r.id, r.text]));
  const rejected: Rejection[] = [];
  let usedTemplate = false;
  const chips = request.chips.map((chip) => {
    const text = written.get(chip.id)?.trim();
    const problem = text
      ? validateReply(text, { kind: chip.kind, required: chip.required, template: chip.text })
      : 'empty';
    if (!text || problem) {
      rejected.push(problem ?? 'empty');
      usedTemplate = true;
      return chip;
    }
    return { ...chip, text };
  });
  return { chips, source: usedTemplate ? 'template' : 'llm', rejected };
}
