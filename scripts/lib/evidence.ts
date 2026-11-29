/** Summaries of the action log. Pure, so the arithmetic is tested. */

export interface ActionRow {
  action: string;
  kind: string;
  chipIndex: number;
  source: string | null;
  result: string;
  ingest: number | null;
  ready: number | null;
  tap: number | null;
  sent: number | null;
  at: number;
}

const SENDS = ['accept_book', 'counter', 'defer_promise', 'yes', 'no', 'ack', 'status', 'custom'];

/** Nearest-rank percentile of a non-empty list. */
export function percentile(values: readonly number[], p: number): number {
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.max(0, Math.ceil((p / 100) * sorted.length) - 1)] ?? NaN;
}

function line(label: string, values: number[]): string {
  if (values.length === 0) return `- ${label}: no samples`;
  const seconds = (ms: number): string => `${(ms / 1000).toFixed(2)} s`;
  return `- ${label}: n=${values.length}, p50 ${seconds(percentile(values, 50))}, p95 ${seconds(percentile(values, 95))}`;
}

const span = (rows: ActionRow[], from: keyof ActionRow, to: keyof ActionRow): number[] =>
  rows.flatMap((r) => {
    const a = r[from];
    const b = r[to];
    return typeof a === 'number' && typeof b === 'number' && b >= a ? [b - a] : [];
  });

export function summarise(rows: readonly ActionRow[]): string {
  if (rows.length === 0) return 'No actions recorded yet.';
  const sends = rows.filter((r) => SENDS.includes(r.kind));
  const delivered = sends.filter((r) => r.result === 'ok');
  const cards = delivered.filter((r) => r.action === 'card');
  const quick = cards.filter((r) => r.kind !== 'custom' && r.chipIndex >= 0 && r.chipIndex <= 1);
  const misses = new Map<string, number>();
  for (const r of sends.filter((s) => s.result !== 'ok')) {
    const key = `${r.kind}: ${r.result}`;
    misses.set(key, (misses.get(key) ?? 0) + 1);
  }
  const day = (ms: number): string => new Date(ms).toISOString().slice(0, 16).replace('T', ' ');
  return [
    `Actions from ${day(rows[0]!.at)} to ${day(rows.at(-1)!.at)} UTC`,
    '',
    'Latency',
    line('Message received to replies ready', span([...rows], 'ingest', 'ready')),
    line(
      'Tap to message delivered, no booking',
      span(
        delivered.filter((r) => r.kind !== 'accept_book'),
        'tap',
        'sent',
      ),
    ),
    line(
      'Tap to message delivered, with booking',
      span(
        delivered.filter((r) => r.kind === 'accept_book'),
        'tap',
        'sent',
      ),
    ),
    '',
    'Replies',
    `- Delivered: ${delivered.length} of ${sends.length} attempts`,
    `- First or second reply chosen: ${quick.length} of ${cards.length} delivered card replies`,
    `- Voice replies: ${cards.filter((r) => r.kind === 'custom').length}`,
    `- Cards worded by template: ${cards.filter((r) => r.source === 'template').length} of ${cards.length}`,
    '',
    'Misses',
    ...(misses.size === 0 ? ['- none'] : [...misses].map(([k, n]) => `- ${k} (${n})`)),
  ].join('\n');
}
