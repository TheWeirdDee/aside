/** Priority rules (FR-TRI-01) and queue order (FR-TRI-02). */
import type { Priority } from '@aside/shared';
import type { Classification } from '../domain.ts';

const URGENT = /\b(urgent|asap|now|emergency|today|call me)\b/i;

export interface TriageInput {
  text: string;
  vip: boolean;
  sticker: boolean;
}

/** Applied at ingest, before any model call. */
export function initialPriority({ text, vip, sticker }: TriageInput): Priority {
  if (vip || URGENT.test(text)) return 'high';
  if (sticker || text.trim().length <= 3) return 'low';
  return 'normal';
}

export function finalPriority(
  initial: Priority,
  vip: boolean,
  classification: Pick<Classification, 'intent' | 'urgency'>,
): Priority {
  if (initial === 'high' || classification.urgency === 'high') return 'high';
  const smallTalk = classification.intent === 'fyi' || classification.intent === 'greeting';
  if (initial === 'low' || (smallTalk && !vip)) return 'low';
  return 'normal';
}

const RANK: Record<Priority, number> = { high: 0, normal: 1, low: 2 };

export function byQueueOrder(
  a: { priority: Priority; receivedAt: number },
  b: { priority: Priority; receivedAt: number },
): number {
  return RANK[a.priority] - RANK[b.priority] || a.receivedAt - b.receivedAt;
}
