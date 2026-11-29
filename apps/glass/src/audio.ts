/** Holds one push-to-talk recording in memory: PCM s16le, 16 kHz, mono. */
import { VOICE } from '@aside/shared';
import { LEVEL_CELLS } from './pages.ts';

/** 200 ms of audio, the window of the level meter. */
const WINDOW_BYTES = (VOICE.sampleRate / 5) * 2;

export interface Recording {
  push(chunk: Uint8Array): void;
  /** True once the maximum length is reached. */
  full(): boolean;
  /** Loudness of the latest 200 ms, from 0 to the number of meter cells. */
  level(): number;
  take(): Uint8Array;
}

export function createRecording(): Recording {
  const chunks: Uint8Array[] = [];
  let bytes = 0;
  return {
    push(chunk) {
      const room = VOICE.maxBytes - bytes;
      if (room <= 0) return;
      const kept = chunk.slice(0, room);
      chunks.push(kept);
      bytes += kept.length;
    },
    full: () => bytes >= VOICE.maxBytes,
    level() {
      let seen = 0;
      let sum = 0;
      let samples = 0;
      for (let i = chunks.length - 1; i >= 0 && seen < WINDOW_BYTES; i -= 1) {
        const chunk = chunks[i];
        if (!chunk) break;
        const view = new DataView(chunk.buffer, chunk.byteOffset, chunk.byteLength);
        for (let offset = 0; offset + 1 < chunk.byteLength; offset += 2) {
          const sample = view.getInt16(offset, true) / 32_768;
          sum += sample * sample;
          samples += 1;
        }
        seen += chunk.byteLength;
      }
      if (samples === 0) return 0;
      // Speech sits well below full scale; the square root spreads the quiet range.
      return Math.min(
        LEVEL_CELLS,
        Math.round(Math.sqrt(Math.sqrt(sum / samples)) * LEVEL_CELLS * 1.4),
      );
    },
    take() {
      const even = bytes - (bytes % 2);
      const pcm = new Uint8Array(even);
      let offset = 0;
      for (const chunk of chunks) {
        if (offset >= even) break;
        pcm.set(chunk.subarray(0, even - offset), offset);
        offset += chunk.length;
      }
      chunks.length = 0;
      bytes = 0;
      return pcm;
    },
  };
}
