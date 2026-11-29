/**
 * Wire contract between the server and the glasses plugin (PRD 12.2).
 * Every glasses-visible string is rendered and measured on the server.
 */
import { z } from 'zod';

export const prioritySchema = z.enum(['high', 'normal', 'low']);
export type Priority = z.infer<typeof prioritySchema>;

export const intentSchema = z.enum([
  'schedule_request',
  'availability_question',
  'eta_status',
  'yes_no_question',
  'info_request',
  'fyi',
  'greeting',
  'other',
]);
export type Intent = z.infer<typeof intentSchema>;

export const chipKindSchema = z.enum([
  'accept_book',
  'counter',
  'defer_promise',
  'yes',
  'no',
  'ack',
  'status',
  'custom',
  /** A reply drafted by the model; its label is the exact text. */
  'suggested',
  'later',
  'open_telegram',
  'retry',
  'dismiss',
  'promise_call_now',
  'promise_snooze',
  'promise_done',
]);
export type ChipKind = z.infer<typeof chipKindSchema>;

/** The reply text stays on the server; the glasses only ever receive the label. */
export const chipSchema = z.object({
  id: z.string(),
  kind: chipKindSchema,
  label: z.string(),
});
export type Chip = z.infer<typeof chipSchema>;

export const cardStateSchema = z.enum(['drafting', 'ready', 'sending', 'failed', 'readonly']);
export type CardViewState = z.infer<typeof cardStateSchema>;

export const cardViewSchema = z.object({
  id: z.string(),
  /** Upper-cased, glasses-safe sender name, at most 18 characters. */
  headerName: z.string(),
  /** Intent phrase, or the failure heading for a failed card. */
  headerPhrase: z.string(),
  /** At most two measured lines. */
  message: z.string(),
  priority: prioritySchema,
  vip: z.boolean(),
  state: cardStateSchema,
  chips: z.array(chipSchema),
  chatId: z.number(),
  receivedAt: z.number(),
});
export type CardView = z.infer<typeof cardViewSchema>;

export const statusViewSchema = z.object({
  meeting: z.object({
    on: z.boolean(),
    until: z.number().nullable(),
    forced: z.boolean(),
  }),
  waiting: z.number(),
  held: z.number(),
  promisesDue: z.number(),
  telegram: z.enum(['ok', 'off', 'no_reply_right']),
  calendar: z.enum(['ok', 'off']),
  replay: z.boolean(),
  /** Pre-rendered status line. */
  line: z.string(),
  /** The next meeting today, pre-rendered; null when there is none. */
  next: z.string().nullable().optional(),
  /** Set while "Unsend last" is still possible. */
  unsendUntil: z.number().nullable(),
});
export type StatusView = z.infer<typeof statusViewSchema>;

export const promiseViewSchema = z.object({
  id: z.string(),
  counterpart: z.string(),
  dueAt: z.number(),
  header: z.string(),
  message: z.string(),
  chips: z.array(chipSchema),
});
export type PromiseView = z.infer<typeof promiseViewSchema>;

export const actCodeSchema = z.enum([
  'conflict',
  'cannot_reply',
  'upstream_error',
  'unknown_outcome',
  'calendar_disconnected',
  'telegram_disconnected',
  'in_progress',
]);

export const actResultSchema = z.object({
  ok: z.boolean(),
  kind: chipKindSchema,
  code: actCodeSchema.optional(),
  /** Header line of the confirmation or failure page. */
  title: z.string(),
  /** Body lines of the confirmation or failure page. */
  lines: z.array(z.string()),
});
export type ActResult = z.infer<typeof actResultSchema>;

export const recentActionSchema = z.object({
  at: z.number(),
  summary: z.string(),
  ok: z.boolean(),
});
export type RecentAction = z.infer<typeof recentActionSchema>;

export const stateSnapshotSchema = z.object({
  cursor: z.number(),
  status: statusViewSchema,
  queue: z.array(cardViewSchema),
  promisesDue: z.array(promiseViewSchema),
  recent: z.array(recentActionSchema),
});
export type StateSnapshot = z.infer<typeof stateSnapshotSchema>;

export const voiceResultSchema = z.object({
  cardId: z.string(),
  transcript: z.string(),
  /** The exact text that will be sent, measured to fit the screen. */
  draft: z.string(),
  chips: z.array(chipSchema),
  conflict: z.boolean(),
});
export type VoiceResult = z.infer<typeof voiceResultSchema>;

export const pushEventSchema = z.discriminatedUnion('type', [
  z.object({ seq: z.number(), type: z.literal('card.upsert'), data: cardViewSchema }),
  z.object({ seq: z.number(), type: z.literal('card.remove'), data: z.object({ id: z.string() }) }),
  z.object({ seq: z.number(), type: z.literal('status.update'), data: statusViewSchema }),
  z.object({ seq: z.number(), type: z.literal('promise.due'), data: promiseViewSchema }),
  z.object({
    seq: z.number(),
    type: z.literal('promise.remove'),
    data: z.object({ id: z.string() }),
  }),
  z.object({ seq: z.number(), type: z.literal('device.revoked'), data: z.object({}) }),
]);
export type PushEvent = z.infer<typeof pushEventSchema>;
export type PushEventType = PushEvent['type'];
export type PushEventData<T extends PushEventType> = Extract<PushEvent, { type: T }>['data'];

export const pairStartSchema = z.object({
  pairingId: z.string(),
  code: z.string(),
  expiresAt: z.number(),
  setupUrl: z.string(),
  botUsername: z.string(),
});
export type PairStart = z.infer<typeof pairStartSchema>;

export const pairStatusSchema = z.discriminatedUnion('state', [
  z.object({ state: z.literal('pending') }),
  z.object({ state: z.literal('claimed'), deviceToken: z.string() }),
]);
export type PairStatus = z.infer<typeof pairStatusSchema>;

export const pollResponseSchema = z.object({
  events: z.array(pushEventSchema),
  cursor: z.number(),
});

/** Limits shared by capture (plugin) and upload (server), PRD FR-VOICE-02. */
export const VOICE = {
  sampleRate: 16_000,
  minBytes: 12_800,
  maxBytes: 480_000,
  maxSeconds: 15,
} as const;
