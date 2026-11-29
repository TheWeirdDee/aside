/**
 * Registers, inspects or removes the Telegram webhook (deployment step).
 *
 *   node --env-file=.env scripts/webhook.ts info | set | delete
 */
import { parseEnv } from '../apps/server/src/env.ts';
import { createApi } from '../apps/server/src/telegram/port.ts';
import { ALLOWED_UPDATES } from '../apps/server/src/telegram/updates.ts';

const command = process.argv[2] ?? 'info';
const env = parseEnv({
  ...process.env,
  ...(command === 'set' ? { TG_UPDATE_MODE: 'webhook' } : { TG_UPDATE_MODE: 'polling' }),
});
const api = createApi(env.TG_BOT_TOKEN);

if (command === 'set') {
  await api.setWebhook(`${env.ASIDE_ORIGIN}/tg/webhook/${env.TG_WEBHOOK_PATH_SECRET}`, {
    secret_token: env.TG_WEBHOOK_SECRET!,
    allowed_updates: [...ALLOWED_UPDATES],
    // Messages that queued before this server existed are outside its reply flow.
    drop_pending_updates: true,
  });
  console.log('Webhook set.');
} else if (command === 'delete') {
  await api.deleteWebhook();
  console.log('Webhook removed.');
} else if (command !== 'info') {
  console.error('Use: info, set or delete');
  process.exit(1);
}

const info = await api.getWebhookInfo();
console.log({
  // The address contains the path secret, so only its host is shown.
  host: info.url ? new URL(info.url).host : null,
  pending: info.pending_update_count,
  lastError: info.last_error_message ?? null,
  allowed: info.allowed_updates ?? null,
});
