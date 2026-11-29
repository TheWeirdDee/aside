/** Disconnecting integrations and deleting everything (FR-PRIV-03, PRD 7.7). */
import type { AppContext } from '../context.ts';
import type { User } from '../db/users.ts';
import { describeError } from '../log.ts';
import { publishStatus } from '../views.ts';

export const REMOVE_BOT_HINT =
  'To finish, remove this bot in Telegram: Settings > Telegram Business > Chatbots.';

async function revokeGoogle(app: AppContext, userId: number): Promise<boolean> {
  const account = app.users.google(userId);
  if (!account || account.status !== 'ok') return true;
  if (!app.oauth) return false;
  try {
    await app.oauth.revoke(account.refreshToken);
    return true;
  } catch (error) {
    app.log.warn({ err: describeError(error) }, 'google revoke failed');
    return false;
  }
}

export async function disconnectGoogle(app: AppContext, user: User): Promise<boolean> {
  const revoked = await revokeGoogle(app, user.id);
  app.db.prepare('DELETE FROM google_accounts WHERE user_id = ?').run(user.id);
  app.calendar.invalidate(user.id);
  await publishStatus(app, user.id);
  return revoked;
}

/** Removes every row for the user. Returns false if Google could not confirm revocation. */
export async function deleteAccount(app: AppContext, user: User): Promise<boolean> {
  const revoked = await revokeGoogle(app, user.id);
  app.bus.publish(user.id, 'device.revoked', {});
  app.users.delete(user.id);
  app.calendar.invalidate(user.id);
  app.db.pragma('wal_checkpoint(TRUNCATE)');
  app.log.info({ userId: user.id }, 'account deleted');
  return revoked;
}
