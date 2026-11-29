/** Wires repositories and services around a set of external ports. */
import { createTasks, type AppConfig, type AppContext } from './context.ts';
import { createCipher } from './crypto.ts';
import { activityRepo } from './db/activity.ts';
import { authRepo } from './db/auth.ts';
import { cardsRepo } from './db/cards.ts';
import { openDb } from './db/db.ts';
import { usersRepo } from './db/users.ts';
import type { CalendarApi, GoogleOAuth } from './google/api.ts';
import { createCalendarService } from './google/calendar.ts';
import type { LlmPort } from './llm/claude.ts';
import type { Logger } from './log.ts';
import { createBus } from './push/bus.ts';
import type { SttPort } from './stt/deepgram.ts';
import type { TelegramPort } from './telegram/port.ts';
import { publishStatus } from './views.ts';

export interface Ports {
  telegram: TelegramPort;
  calendarApi: CalendarApi;
  oauth: GoogleOAuth | null;
  llm: LlmPort | null;
  stt: SttPort | null;
}

export function buildContext(input: {
  config: AppConfig;
  databasePath: string;
  dataKey: string;
  log: Logger;
  ports: Ports;
  now?: () => number;
}): AppContext {
  const now = input.now ?? Date.now;
  const db = openDb(input.databasePath);
  const cipher = createCipher(input.dataKey);
  const users = usersRepo(db, cipher);
  const activity = activityRepo(db, cipher);
  const { ports } = input;

  const app: AppContext = {
    config: input.config,
    db,
    cipher,
    log: input.log,
    now,
    users,
    cards: cardsRepo(db, cipher),
    activity,
    auth: authRepo(db, cipher),
    telegram: ports.telegram,
    oauth: ports.oauth,
    llm: ports.llm,
    stt: ports.stt,
    bus: createBus(activity, now),
    tasks: createTasks(input.log),
    calendar: createCalendarService({
      users,
      api: ports.calendarApi,
      oauth: ports.oauth,
      now,
      onDisconnected: (userId) => {
        app.tasks.run('calendar-off', async () => {
          await publishStatus(app, userId);
          const connection = app.users.activeConnection(userId);
          if (!connection) return;
          await app.telegram.notify(
            connection.userChatId,
            'Google Calendar disconnected. Send /setup to reconnect it.',
          );
        });
      },
    }),
  };
  return app;
}
