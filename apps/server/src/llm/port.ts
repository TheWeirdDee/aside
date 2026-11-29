/** What the engine needs from a language model, independent of the provider. */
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
