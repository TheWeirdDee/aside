/**
 * Gemini access through the Interactions API. Output is constrained to a JSON
 * schema and re-validated by the caller; the model never triggers an action.
 */
import { z } from 'zod';
import { DAY } from '../domain.ts';
import type { LlmPort, LlmRequest } from './port.ts';
import { LlmError } from './port.ts';

const ENDPOINT = 'https://generativelanguage.googleapis.com/v1beta/interactions';
const API_REVISION = '2026-05-20';
const MAX_CONCURRENT = 4;
const DAILY_LIMIT_PER_USER = 600;

const responseSchema = z.object({
  status: z.string().optional(),
  steps: z
    .array(
      z.object({
        type: z.string(),
        content: z.array(z.object({ type: z.string(), text: z.string().optional() })).optional(),
      }),
    )
    .default([]),
});

export function createGemini(options: {
  apiKey: string;
  model: string;
  now: () => number;
  fetch?: typeof fetch;
}): LlmPort {
  const fetcher = options.fetch ?? fetch;
  const usage = new Map<string, number>();
  const waiting: Array<() => void> = [];
  let active = 0;

  const acquire = async (): Promise<void> => {
    if (active >= MAX_CONCURRENT) await new Promise<void>((resolve) => waiting.push(resolve));
    else active += 1;
  };
  const release = (): void => {
    const next = waiting.shift();
    if (next) next();
    else active -= 1;
  };

  const spend = (userId: number): void => {
    const day = Math.floor(options.now() / DAY);
    const key = `${userId}:${day}`;
    const used = usage.get(key) ?? 0;
    if (used >= DAILY_LIMIT_PER_USER) throw new LlmError('daily model limit reached');
    for (const old of usage.keys()) if (!old.endsWith(`:${day}`)) usage.delete(old);
    usage.set(key, used + 1);
  };

  const call = async (r: LlmRequest, signal: AbortSignal): Promise<unknown> => {
    const response = await fetcher(ENDPOINT, {
      method: 'POST',
      headers: {
        'x-goog-api-key': options.apiKey,
        'Api-Revision': API_REVISION,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        model: options.model,
        system_instruction: r.system,
        input: r.input,
        response_format: { type: 'text', mime_type: 'application/json', schema: r.schema },
        // Latency matters more than deliberation for a one-line reply.
        generation_config: { thinking_level: 'minimal', max_output_tokens: r.maxTokens },
        // Message text must not be kept as a stored conversation.
        store: false,
      }),
      signal,
    });
    if (!response.ok) {
      // The body can echo the request, so only the status is reported.
      await response.body?.cancel();
      throw new LlmError(`model request failed with status ${response.status}`);
    }
    const parsed = responseSchema.parse(await response.json());
    if (parsed.status && parsed.status !== 'completed') {
      throw new LlmError(`model stopped: ${parsed.status}`);
    }
    const text = parsed.steps
      .filter((s) => s.type === 'model_output')
      .flatMap((s) => s.content ?? [])
      .filter((c) => c.type === 'text')
      .map((c) => c.text ?? '')
      .join('');
    if (!text) throw new LlmError('model returned no text');
    return JSON.parse(text) as unknown;
  };

  return {
    async json(r) {
      spend(r.userId);
      await acquire();
      const signal = AbortSignal.timeout(r.timeoutMs);
      try {
        try {
          return await call(r, signal);
        } catch (error) {
          // One retry for a dropped connection, never after a timeout or an answer.
          if (!(error instanceof TypeError) || signal.aborted) throw error;
          return await call(r, signal);
        }
      } finally {
        release();
      }
    },
  };
}
