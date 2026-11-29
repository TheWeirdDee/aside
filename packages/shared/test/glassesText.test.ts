import { getTextWidth, measureTextWrap } from '@evenrealities/pretext';
import { describe, expect, it } from 'vitest';
import { fitLine, fitLines, fitListLabel, toGlassesSafe, utf8Length } from '../src/index.ts';

describe('glasses-safe text (PRD 9.8)', () => {
  it('straightens quotes and dashes, strips emoji and collapses space', () => {
    expect(toGlassesSafe('“Hi”  — it’s 👍🏽 fine\n\nthen…')).toBe('"Hi" - it\'s fine then…');
  });

  it('drops glyphs the firmware cannot draw but keeps the ones Aside uses', () => {
    expect(toGlassesSafe('ok ✓')).toBe('ok');
    expect(toGlassesSafe('★ · ━ ─')).toBe('★ · ━ ─');
  });

  it('fits one line by measured width', () => {
    const long = 'W'.repeat(200);
    const fitted = fitLine(long);
    expect(fitted.endsWith('...')).toBe(true);
    expect(getTextWidth(fitted)).toBeLessThanOrEqual(552);
    expect(fitLine('short')).toBe('short');
  });

  it('limits wrapped text to the requested lines', () => {
    const text = 'could you please look at this when you get a chance '.repeat(8);
    const fitted = fitLines(text, 2);
    expect(measureTextWrap(fitted, 552).lineCount).toBeLessThanOrEqual(2);
  });

  it('keeps list labels within 60 bytes and one line', () => {
    for (const label of ['é'.repeat(80), 'Offer tomorrow 3:30pm or '.repeat(5), 'Ж'.repeat(90)]) {
      const fitted = fitListLabel(label);
      expect(utf8Length(fitted)).toBeLessThanOrEqual(60);
      expect(getTextWidth(fitted)).toBeLessThanOrEqual(552);
    }
  });
});
