/** Shared HTTP helpers: error shape, input parsing and rate limits (SEC-08). */
import type { Context } from 'hono';
import { HTTPException } from 'hono/http-exception';
import type { ContentfulStatusCode } from 'hono/utils/http-status';
import type { z } from 'zod';

export class ApiError extends Error {
  readonly status: ContentfulStatusCode;
  readonly code: string;
  constructor(status: ContentfulStatusCode, code: string, message: string) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

export function errorBody(code: string, message: string) {
  return { error: { code, message } };
}

export async function readJson<T extends z.ZodType>(c: Context, schema: T): Promise<z.infer<T>> {
  let raw: unknown;
  try {
    raw = await c.req.json();
  } catch (error) {
    if (error instanceof HTTPException) throw error;
    throw new ApiError(400, 'invalid_request', 'Body must be JSON.');
  }
  const parsed = schema.safeParse(raw);
  if (!parsed.success) {
    const where = parsed.error.issues.map((i) => i.path.join('.') || 'body').join(', ');
    throw new ApiError(400, 'invalid_request', `Invalid fields: ${where}`);
  }
  return parsed.data;
}

export interface RateLimiter {
  /** Records an attempt; false when the key is over its limit. */
  take(key: string): boolean;
  /** True when no further attempt is allowed, without recording one. */
  blocked(key: string): boolean;
}

/** In-memory sliding window; one process serves the whole deployment. */
export function rateLimiter(limit: number, windowMs: number, now: () => number): RateLimiter {
  const hits = new Map<string, number[]>();
  let swept = 0;
  const recent = (key: string): number[] => {
    const since = now() - windowMs;
    if (now() - swept > windowMs) {
      swept = now();
      for (const [k, times] of hits) if ((times.at(-1) ?? 0) <= since) hits.delete(k);
    }
    const kept = (hits.get(key) ?? []).filter((t) => t > since);
    hits.set(key, kept);
    return kept;
  };
  return {
    take(key) {
      const list = recent(key);
      if (list.length >= limit) return false;
      list.push(now());
      return true;
    },
    blocked: (key) => recent(key).length >= limit,
  };
}
