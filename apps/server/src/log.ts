/**
 * Structured logging. Message content, credentials and Meet links are redacted
 * (FR-PRIV-02, PRD 17.4). Call sites pass ids, kinds and timings only.
 */
import { pino, type Logger, type DestinationStream } from 'pino';

const SECRET_KEYS = [
  'text',
  'message',
  'caption',
  'transcript',
  'draft',
  'replies',
  'suggestions',
  'label',
  'chips',
  'token',
  'deviceToken',
  'refresh_token',
  'access_token',
  'uri',
  'meetUrl',
  'code',
  'authorization',
  'apiKey',
];

export const REDACT_PATHS = [
  ...SECRET_KEYS,
  ...SECRET_KEYS.map((k) => `*.${k}`),
  ...SECRET_KEYS.map((k) => `*.*.${k}`),
  'req.headers.authorization',
  'req.headers.cookie',
  'req.headers["x-telegram-bot-api-secret-token"]',
];

export type { Logger };

export function createLogger(level: string, destination?: DestinationStream): Logger {
  const options = { level, redact: { paths: REDACT_PATHS, censor: '[redacted]' } };
  return destination ? pino(options, destination) : pino(options);
}

/**
 * Error summary that is safe to log. Upstream error messages can echo request
 * data (URLs carry the bot token), so secrets are scrubbed.
 */
export function describeError(error: unknown): { name: string; reason: string } {
  const name = error instanceof Error ? error.name : 'Error';
  const raw = error instanceof Error ? error.message : String(error);
  const reason = raw
    .replace(/bot\d+:[A-Za-z0-9_-]+/g, 'bot[redacted]')
    .replace(/(token|key|code|secret)=[^&\s]+/gi, '$1=[redacted]')
    .slice(0, 300);
  return { name, reason };
}
