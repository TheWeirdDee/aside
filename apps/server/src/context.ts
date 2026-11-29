/** The dependencies every server module receives. Tests and replay swap the ports. */
import type { Cipher } from './crypto.ts';
import type { activityRepo } from './db/activity.ts';
import type { AuthRepo } from './db/auth.ts';
import type { CardsRepo } from './db/cards.ts';
import type { Db } from './db/db.ts';
import type { UsersRepo, User } from './db/users.ts';
import type { GoogleOAuth } from './google/api.ts';
import type { CalendarService } from './google/calendar.ts';
import type { LlmPort } from './llm/claude.ts';
import type { Logger } from './log.ts';
import { describeError } from './log.ts';
import type { Bus } from './push/bus.ts';
import type { SttPort } from './stt/deepgram.ts';
import type { TelegramPort } from './telegram/port.ts';

export interface AppConfig {
  origin: string;
  botUsername: string;
  version: string;
  replay: boolean;
  webhook: { secret: string; pathSecret: string } | null;
  /** Replay mode pairs the simulator without a setup page. */
  onPairingStarted?: (code: string) => void;
}

export interface Repos {
  users: UsersRepo;
  cards: CardsRepo;
  activity: ReturnType<typeof activityRepo>;
  auth: AuthRepo;
}

export interface AppContext extends Repos {
  config: AppConfig;
  db: Db;
  cipher: Cipher;
  log: Logger;
  now: () => number;
  telegram: TelegramPort;
  calendar: CalendarService;
  oauth: GoogleOAuth | null;
  llm: LlmPort | null;
  stt: SttPort | null;
  bus: Bus;
  tasks: Tasks;
}

export interface Tasks {
  /** Runs background work whose failure is logged, never thrown. */
  run(name: string, work: () => Promise<unknown>): void;
  /** Resolves when no background work is left (shutdown and tests). */
  idle(): Promise<void>;
}

export function createTasks(log: Logger): Tasks {
  const active = new Set<Promise<void>>();
  return {
    run(name, work) {
      const task: Promise<void> = Promise.resolve()
        .then(work)
        .then(
          () => undefined,
          (error: unknown) => {
            log.error({ task: name, err: describeError(error) }, 'background task failed');
          },
        )
        .finally(() => active.delete(task));
      active.add(task);
    },
    async idle() {
      while (active.size > 0) await Promise.all(active);
    },
  };
}

/** The zone used to word times when the calendar cannot supply one. */
export function userTimeZone(app: Pick<AppContext, 'users'>, user: User): string {
  return (
    user.prefs.tzOverride ?? app.users.google(user.id)?.calendarTz ?? user.prefs.browserTz ?? 'UTC'
  );
}
