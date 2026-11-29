-- PRD 11. All times are Unix milliseconds UTC. *_enc columns are AES-256-GCM.

CREATE TABLE users (
  id                 INTEGER PRIMARY KEY,
  tg_user_id         INTEGER NOT NULL UNIQUE,
  tg_username        TEXT,
  display_name       TEXT NOT NULL,
  prefs_json         TEXT NOT NULL DEFAULT '{}',
  forced_on_until    INTEGER,
  forced_off_until   INTEGER,
  meeting_end        INTEGER,                          -- end of the meeting last observed
  created_at         INTEGER NOT NULL,
  updated_at         INTEGER NOT NULL
);

CREATE TABLE business_connections (
  id                        TEXT PRIMARY KEY,
  user_id                   INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  user_chat_id              INTEGER NOT NULL,
  is_enabled                INTEGER NOT NULL,
  can_reply                 INTEGER NOT NULL DEFAULT 0,
  can_read_messages         INTEGER NOT NULL DEFAULT 0,
  can_delete_sent_messages  INTEGER NOT NULL DEFAULT 0,
  updated_at                INTEGER NOT NULL
);
CREATE INDEX bc_user ON business_connections(user_id);

CREATE TABLE google_accounts (
  user_id            INTEGER PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  refresh_token_enc  BLOB NOT NULL,
  access_token_enc   BLOB,
  access_expires_at  INTEGER,
  scopes             TEXT NOT NULL,
  calendar_tz        TEXT,
  status             TEXT NOT NULL CHECK (status IN ('ok','revoked')),
  updated_at         INTEGER NOT NULL
);

CREATE TABLE setup_tokens (
  token_hash  TEXT PRIMARY KEY,
  user_id     INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  expires_at  INTEGER NOT NULL,
  used_at     INTEGER
);

CREATE TABLE web_sessions (
  id_hash             TEXT PRIMARY KEY,
  user_id             INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  expires_at          INTEGER NOT NULL,
  oauth_state_hash    TEXT,
  oauth_verifier_enc  BLOB
);

CREATE TABLE pairings (
  id                TEXT PRIMARY KEY,
  code_hash         TEXT NOT NULL UNIQUE,
  expires_at        INTEGER NOT NULL,
  claimed_user_id   INTEGER REFERENCES users(id) ON DELETE CASCADE,
  device_token_enc  BLOB                                -- deleted after first delivery
);

CREATE TABLE devices (
  id            TEXT PRIMARY KEY,
  user_id       INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  token_hash    TEXT NOT NULL UNIQUE,
  created_at    INTEGER NOT NULL,
  last_seen_at  INTEGER,
  revoked_at    INTEGER
);
CREATE INDEX devices_user ON devices(user_id);

CREATE TABLE chat_prefs (
  user_id       INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  tg_chat_id    INTEGER NOT NULL,
  display_name  TEXT,
  is_vip        INTEGER NOT NULL DEFAULT 0,
  muted_until   INTEGER,
  PRIMARY KEY (user_id, tg_chat_id)
);

CREATE TABLE cards (
  id             TEXT PRIMARY KEY,
  user_id        INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  connection_id  TEXT NOT NULL,
  tg_chat_id     INTEGER NOT NULL,
  tg_message_id  INTEGER NOT NULL,                      -- message that a reply quotes
  sender_name    TEXT NOT NULL,
  sender_handle  TEXT,
  text_enc       BLOB,                                  -- purged within 24 h
  excerpt_enc    BLOB,                                  -- purged within 24 h
  merged_count   INTEGER NOT NULL DEFAULT 0,
  priority       TEXT NOT NULL CHECK (priority IN ('high','normal','low')),
  intent         TEXT,
  chips_enc      BLOB,                                  -- planned replies, purged within 24 h
  chips_source   TEXT CHECK (chips_source IN ('llm','template','voice')),
  revision       INTEGER NOT NULL DEFAULT 1,
  state          TEXT NOT NULL CHECK (state IN
    ('drafting','ready','sending','sent','later','answered_elsewhere',
     'dismissed','expired','failed','readonly')),
  failure_json   TEXT,                                  -- reason and failed chip id, no content
  later_until    INTEGER,
  received_at    INTEGER NOT NULL,
  updated_at     INTEGER NOT NULL
);
CREATE INDEX cards_queue ON cards(user_id, state, received_at);
CREATE INDEX cards_chat ON cards(user_id, tg_chat_id, received_at);

-- One row per Telegram message that fed a card; gives per-message idempotency.
CREATE TABLE card_messages (
  connection_id  TEXT NOT NULL,
  tg_chat_id     INTEGER NOT NULL,
  tg_message_id  INTEGER NOT NULL,
  card_id        TEXT NOT NULL REFERENCES cards(id) ON DELETE CASCADE,
  PRIMARY KEY (connection_id, tg_chat_id, tg_message_id)
);

CREATE TABLE promises (
  id              TEXT PRIMARY KEY,
  user_id         INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  card_id         TEXT REFERENCES cards(id) ON DELETE SET NULL,
  tg_chat_id      INTEGER NOT NULL,
  connection_id   TEXT NOT NULL,
  counterpart     TEXT NOT NULL,
  summary_enc     BLOB,                                 -- our own reply, purged within 24 h
  due_at          INTEGER NOT NULL,
  gcal_event_id   TEXT,
  status          TEXT NOT NULL CHECK (status IN ('open','done','cancelled')),
  notified_at     INTEGER,
  created_at      INTEGER NOT NULL,
  updated_at      INTEGER NOT NULL
);
CREATE INDEX promises_due ON promises(status, due_at);
CREATE UNIQUE INDEX promises_one_open ON promises(user_id, tg_chat_id) WHERE status = 'open';

CREATE TABLE sent_messages (                            -- for Unsend (120 s) and echo detection
  id              TEXT PRIMARY KEY,
  user_id         INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  card_id         TEXT,
  connection_id   TEXT NOT NULL,
  tg_chat_id      INTEGER NOT NULL,
  tg_message_ids  TEXT NOT NULL,                        -- JSON array
  gcal_event_id   TEXT,
  promise_id      TEXT,
  sent_at         INTEGER NOT NULL
);
CREATE INDEX sent_user ON sent_messages(user_id, sent_at);

CREATE TABLE actions_log (                              -- never any message content
  id                TEXT PRIMARY KEY,
  user_id           INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  card_id           TEXT,
  client_action_id  TEXT NOT NULL,
  action            TEXT NOT NULL,
  chip_kind         TEXT,
  chip_index        INTEGER,
  chips_source      TEXT,
  result            TEXT NOT NULL,
  result_json       TEXT,
  t_ingest INTEGER, t_ready INTEGER, t_tap INTEGER,
  t_event_created INTEGER, t_meet_ready INTEGER, t_tg_sent INTEGER, t_done INTEGER,
  created_at        INTEGER NOT NULL,
  UNIQUE (user_id, client_action_id)
);

CREATE TABLE push_events (
  seq          INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id      INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  type         TEXT NOT NULL,
  payload_enc  BLOB NOT NULL,                           -- contains rendered message text
  created_at   INTEGER NOT NULL
);
CREATE INDEX push_user_seq ON push_events(user_id, seq);

CREATE TABLE tg_updates (                               -- webhook retry idempotency
  update_id    INTEGER PRIMARY KEY,
  received_at  INTEGER NOT NULL
);
