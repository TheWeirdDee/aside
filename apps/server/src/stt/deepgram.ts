/** Deepgram pre-recorded transcription of raw PCM (PRD 15.3). Audio is never stored. */
import { z } from 'zod';
import { VOICE } from '@aside/shared';

export interface SttPort {
  transcribe(pcm: Uint8Array, language: string): Promise<string>;
}

export class SttError extends Error {}

const response = z.object({
  results: z.object({
    channels: z.array(z.object({ alternatives: z.array(z.object({ transcript: z.string() })) })),
  }),
});

export function createDeepgram(apiKey: string, fetcher: typeof fetch = fetch): SttPort {
  return {
    async transcribe(pcm, language) {
      const query = new URLSearchParams({
        model: 'nova-3',
        encoding: 'linear16',
        sample_rate: String(VOICE.sampleRate),
        channels: '1',
        smart_format: 'true',
        language,
      });
      let reply: Response;
      try {
        reply = await fetcher(`https://api.deepgram.com/v1/listen?${query.toString()}`, {
          method: 'POST',
          headers: {
            Authorization: `Token ${apiKey}`,
            'Content-Type': 'application/octet-stream',
          },
          body: new Uint8Array(pcm),
          signal: AbortSignal.timeout(4_000),
        });
      } catch {
        throw new SttError('speech service unreachable');
      }
      if (!reply.ok) throw new SttError(`speech service error ${reply.status}`);
      const parsed = response.parse(await reply.json());
      return parsed.results.channels[0]?.alternatives[0]?.transcript.trim() ?? '';
    },
  };
}
