/**
 * Claude access (PRD 14.10, 15.4). Output is constrained to a JSON schema and
 * still re-validated by the caller; the model never triggers an action.
 */
import Anthropic from '@anthropic-ai/sdk';
import { DAY } from '../domain.ts';

export interface LlmRequest {
  userId: number;
  system: string;
  input: string;
  schema: Record<string, unknown>;
  maxTokens: number;
  timeoutMs: number;
}

export interface LlmPort {
  /** Returns the parsed JSON object. Throws on timeout, refusal or bad output. */
  json(request: LlmRequest): Promise<unknown>;
}

export class LlmError extends Error {}

const MAX_CONCURRENT = 8;
const DAILY_LIMIT_PER_USER = 600;

export function createClaude(options: {
  apiKey: string;
  model: string;
  now: () => number;
  fetch?: typeof fetch;
}): LlmPort {
  const client = new Anthropic({
    apiKey: options.apiKey,
    maxRetries: 0,
    ...(options.fetch ? { fetch: options.fetch } : {}),
  });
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
    const response = await client.messages.create(
      {
        model: options.model,
        max_tokens: r.maxTokens,
        system: r.system,
        messages: [{ role: 'user', content: r.input }],
        // Latency matters more than deliberation for a one-line label.
        thinking: { type: 'disabled' },
        output_config: { effort: 'low', format: { type: 'json_schema', schema: r.schema } },
      },
      { signal, timeout: r.timeoutMs },
    );
    if (response.stop_reason !== 'end_turn') {
      throw new LlmError(`model stopped: ${response.stop_reason}`);
    }
    for (const block of response.content) {
      if (block.type === 'text') return JSON.parse(block.text) as unknown;
    }
    throw new LlmError('model returned no text');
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
          // One retry for a dropped connection, never after a timeout.
          const dropped =
            error instanceof Anthropic.APIConnectionError &&
            !(error instanceof Anthropic.APIConnectionTimeoutError);
          if (!dropped || signal.aborted) throw error;
          return await call(r, signal);
        }
      } finally {
        release();
      }
    },
  };
}
