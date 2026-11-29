import { describe, expect, it } from 'vitest';
import { percentile, summarise, type ActionRow } from '../lib/evidence.ts';

const row = (over: Partial<ActionRow>): ActionRow => ({
  action: 'card',
  kind: 'ack',
  chipIndex: 0,
  source: 'template',
  result: 'ok',
  ingest: 0,
  ready: 1000,
  tap: 2000,
  sent: 2500,
  at: 0,
  ...over,
});

describe('evidence summary (PRD 21)', () => {
  it('uses nearest-rank percentiles', () => {
    const values = [5, 1, 4, 2, 3];
    expect([percentile(values, 50), percentile(values, 95)]).toEqual([3, 5]);
  });

  it('reports sample sizes, chosen replies and every miss', () => {
    const text = summarise([
      row({}),
      row({ kind: 'accept_book', sent: 6000 }),
      row({ kind: 'counter', chipIndex: 2 }),
      row({ kind: 'yes', result: 'conflict', sent: null }),
      row({ kind: 'later', sent: null }),
    ]);
    expect(text).toContain('Tap to message delivered, no booking: n=2, p50 0.50 s, p95 0.50 s');
    expect(text).toContain('with booking: n=1, p50 4.00 s');
    expect(text).toContain('Delivered: 3 of 4 attempts');
    expect(text).toContain('First or second reply chosen: 2 of 3');
    expect(text).toContain('- yes: conflict (1)');
  });

  it('claims nothing without data', () => {
    expect(summarise([])).toBe('No actions recorded yet.');
  });
});
