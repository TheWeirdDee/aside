/**
 * Text safety for the G2 firmware font (PRD 9.8). Glyphs the font does not have
 * are dropped silently on hardware, so every string is cleaned and measured here.
 */
import { getAdvW, getTextWidth, measureTextWrap } from '@evenrealities/pretext';

export const SCREEN = {
  width: 576,
  height: 288,
  lineHeight: 27,
  listItemHeight: 40,
  /** Safe inner width for one line of text or a list label (12 px padding per side). */
  textWidth: 552,
  /** Firmware and simulator cap list labels at 63 bytes; Aside keeps a margin. */
  listLabelBytes: 60,
} as const;

const REPLACEMENTS: ReadonlyArray<[RegExp, string]> = [
  [/[‘’‚′]/g, "'"],
  [/[“”„″]/g, '"'],
  [/[‒–—―]/g, '-'],
  [/ /g, ' '],
];

const PICTOGRAPHIC = /[\p{Extended_Pictographic}\p{Regional_Indicator}\u{FE0F}\u{200D}]/gu;

function hasGlyph(char: string): boolean {
  const code = char.codePointAt(0);
  return code !== undefined && (char === '\n' || getAdvW(code) > 0);
}

/** Returns text containing only glyphs the firmware can draw, on a single line. */
export function toGlassesSafe(input: string): string {
  let text = input.normalize('NFC');
  for (const [pattern, replacement] of REPLACEMENTS) text = text.replace(pattern, replacement);
  // The star is a font glyph even though Unicode classes it as pictographic.
  text = text.replace(PICTOGRAPHIC, (c) => (c === '★' ? c : ''));
  text = text.replace(/\s+/g, ' ');
  return Array.from(text).filter(hasGlyph).join('').replace(/ {2,}/g, ' ').trim();
}

function truncateToFit(text: string, fits: (candidate: string) => boolean): string {
  if (fits(text)) return text;
  const chars = Array.from(text);
  let low = 0;
  let high = chars.length;
  while (low < high) {
    const mid = Math.ceil((low + high) / 2);
    if (fits(`${chars.slice(0, mid).join('').trimEnd()}...`)) low = mid;
    else high = mid - 1;
  }
  return `${chars.slice(0, low).join('').trimEnd()}...`;
}

export function fitsLine(text: string, maxWidth: number = SCREEN.textWidth): boolean {
  return getTextWidth(text) <= maxWidth;
}

/** One line, truncated with "..." if wider than `maxWidth`. */
export function fitLine(text: string, maxWidth: number = SCREEN.textWidth): string {
  return truncateToFit(text, (candidate) => fitsLine(candidate, maxWidth));
}

export function lineCount(text: string, maxWidth: number = SCREEN.textWidth): number {
  return measureTextWrap(text, maxWidth).lineCount;
}

/** Wrapped text limited to `maxLines`, truncated with "..." when longer. */
export function fitLines(
  text: string,
  maxLines: number,
  maxWidth: number = SCREEN.textWidth,
): string {
  return truncateToFit(text, (candidate) => lineCount(candidate, maxWidth) <= maxLines);
}

export function utf8Length(text: string): number {
  return new TextEncoder().encode(text).length;
}

/** A list label: one measured line within the firmware byte cap. */
export function fitListLabel(text: string): string {
  return truncateToFit(
    toGlassesSafe(text),
    (candidate) => fitsLine(candidate) && utf8Length(candidate) <= SCREEN.listLabelBytes,
  );
}
