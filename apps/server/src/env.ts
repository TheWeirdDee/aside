/** Validated process configuration (PRD 18.1). Values are never logged. */
import { z } from 'zod';

const optional = z
  .string()
  .optional()
  .transform((v) => (v && v.trim() ? v.trim() : null));

const base64Key = z
  .string()
  .refine((v) => Buffer.from(v, 'base64').length === 32, 'must be 32 bytes, base64 encoded');

const schema = z
  .object({
    NODE_ENV: z.enum(['development', 'production', 'test']).default('development'),
    PORT: z.coerce.number().int().min(1).max(65535).default(8787),
    /** Interface to listen on. Production defaults to loopback, behind the proxy. */
    HOST: optional,
    ASIDE_ORIGIN: z.url().transform((v) => new URL(v).origin),
    ASIDE_DATA_KEY: base64Key,
    DATABASE_PATH: z.string().min(1).default('./data/aside.db'),
    TG_BOT_TOKEN: z.string().regex(/^\d+:[A-Za-z0-9_-]{30,}$/, 'is not a bot token'),
    TG_BOT_USERNAME: z.string().min(3),
    TG_UPDATE_MODE: z.enum(['webhook', 'polling']).default('webhook'),
    TG_WEBHOOK_SECRET: optional,
    TG_WEBHOOK_PATH_SECRET: optional,
    GOOGLE_CLIENT_ID: optional,
    GOOGLE_CLIENT_SECRET: optional,
    GEMINI_API_KEY: optional,
    GEMINI_MODEL: z.string().min(1).default('gemini-3.5-flash-lite'),
    DEEPGRAM_API_KEY: optional,
    LOG_LEVEL: z.enum(['fatal', 'error', 'warn', 'info', 'debug', 'silent']).default('info'),
  })
  .superRefine((env, ctx) => {
    if (env.TG_UPDATE_MODE === 'webhook') {
      for (const name of ['TG_WEBHOOK_SECRET', 'TG_WEBHOOK_PATH_SECRET'] as const) {
        const value = env[name];
        if (!value || !/^[A-Za-z0-9_-]{16,256}$/.test(value)) {
          ctx.addIssue({
            code: 'custom',
            path: [name],
            message: 'is required in webhook mode (16-256 characters of A-Z a-z 0-9 _ -)',
          });
        }
      }
      if (!env.ASIDE_ORIGIN.startsWith('https://')) {
        ctx.addIssue({
          code: 'custom',
          path: ['ASIDE_ORIGIN'],
          message: 'must be https in webhook mode',
        });
      }
    }
    if (env.NODE_ENV === 'production' && !env.ASIDE_ORIGIN.startsWith('https://')) {
      ctx.addIssue({ code: 'custom', path: ['ASIDE_ORIGIN'], message: 'must be https' });
    }
  });

export type Env = z.infer<typeof schema>;

export class ConfigError extends Error {}

export function parseEnv(source: Record<string, string | undefined>): Env {
  const result = schema.safeParse(source);
  if (!result.success) {
    const problems = result.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`);
    throw new ConfigError(`Invalid configuration:\n  ${problems.join('\n  ')}`);
  }
  return result.data;
}
