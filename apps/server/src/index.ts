/** Server entry point. ASIDE_REPLAY=1 starts the credential-free replay instead. */
import { createRequire } from 'node:module';
import { createApp } from './app.ts';
import { buildContext } from './build.ts';
import { ConfigError, parseEnv } from './env.ts';
import { createCalendarApi, createGoogleOAuth } from './google/api.ts';
import { createClaude } from './llm/claude.ts';
import { createLogger, describeError } from './log.ts';
import { recover, startScheduler } from './scheduler.ts';
import { listen } from './serve.ts';
import { createDeepgram } from './stt/deepgram.ts';
import { BOT_COMMANDS } from './telegram/notices.ts';
import { createPollingApi, startPolling, type Poller } from './telegram/polling.ts';
import { createApi, createTelegram } from './telegram/port.ts';

const { version } = createRequire(import.meta.url)('../package.json') as { version: string };

async function main(): Promise<void> {
  if (process.env.ASIDE_REPLAY === '1') {
    const { startReplay } = await import('./replay/server.ts');
    startReplay(version);
    return;
  }

  const env = parseEnv(process.env);
  const log = createLogger(env.LOG_LEVEL);
  const api = createApi(env.TG_BOT_TOKEN);
  const googleReady = env.GOOGLE_CLIENT_ID !== null && env.GOOGLE_CLIENT_SECRET !== null;

  const app = buildContext({
    config: {
      origin: env.ASIDE_ORIGIN,
      botUsername: env.TG_BOT_USERNAME,
      version,
      replay: false,
      webhook:
        env.TG_UPDATE_MODE === 'webhook'
          ? { secret: env.TG_WEBHOOK_SECRET!, pathSecret: env.TG_WEBHOOK_PATH_SECRET! }
          : null,
    },
    databasePath: env.DATABASE_PATH,
    dataKey: env.ASIDE_DATA_KEY,
    log,
    ports: {
      telegram: createTelegram(api),
      calendarApi: createCalendarApi(),
      oauth: googleReady
        ? createGoogleOAuth({
            clientId: env.GOOGLE_CLIENT_ID!,
            clientSecret: env.GOOGLE_CLIENT_SECRET!,
            redirectUri: `${env.ASIDE_ORIGIN}/auth/google/callback`,
          })
        : null,
      llm: env.ANTHROPIC_API_KEY
        ? createClaude({ apiKey: env.ANTHROPIC_API_KEY, model: env.ANTHROPIC_MODEL, now: Date.now })
        : null,
      stt: env.DEEPGRAM_API_KEY ? createDeepgram(env.DEEPGRAM_API_KEY) : null,
    },
  });

  if (!googleReady) log.warn('GOOGLE_CLIENT_ID/SECRET missing: calendar features are off');
  if (!env.ANTHROPIC_API_KEY) log.warn('ANTHROPIC_API_KEY missing: replies use templates');
  if (!env.DEEPGRAM_API_KEY) log.warn('DEEPGRAM_API_KEY missing: voice is off');

  recover(app);
  const stopScheduler = startScheduler(app);

  let poller: Poller | null = null;
  if (env.TG_UPDATE_MODE === 'polling') {
    // getUpdates is refused while a webhook is registered.
    const info = await api.getWebhookInfo();
    if (info.url) {
      throw new ConfigError(
        'A webhook is registered for this bot. Remove it with: node --env-file=.env scripts/webhook.ts delete',
      );
    }
    poller = startPolling(app, createPollingApi(env.TG_BOT_TOKEN));
    log.info('receiving Telegram updates by long polling');
  }
  app.tasks.run('commands', () => api.setMyCommands(BOT_COMMANDS));

  const server = createApp(app, {
    readiness: () => ({
      updates: env.TG_UPDATE_MODE,
      telegramPolling: poller ? poller.healthy : 'webhook',
    }),
  });
  const hostname = env.HOST ?? (env.NODE_ENV === 'production' ? '127.0.0.1' : undefined);
  listen(app, server, { port: env.PORT, ...(hostname ? { hostname } : {}) }, async () => {
    stopScheduler();
    await poller?.stop();
  });
}

main().catch((error: unknown) => {
  // Configuration problems name the variable, never its value.
  if (error instanceof ConfigError) console.error(error.message);
  else console.error(describeError(error));
  process.exit(1);
});
