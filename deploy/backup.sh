#!/bin/sh
# Nightly copy of the database, keeping the last three (PRD 17.2). Message content
# is removed from the copy, so a backup never extends the 24 hour retention
# promise (SEC-05). Run from cron as the aside user.
set -eu
DB="${DATABASE_PATH:-/var/lib/aside/aside.db}"
DIR="${BACKUP_DIR:-/var/backups/aside}"
mkdir -p "$DIR"
chmod 700 "$DIR"
OUT="$DIR/aside-$(date -u +%Y%m%d).db"
rm -f "$OUT"
sqlite3 "$DB" "VACUUM INTO '$OUT'"
sqlite3 "$OUT" "PRAGMA secure_delete = ON;
  UPDATE cards SET text_enc = NULL, excerpt_enc = NULL, chips_enc = NULL;
  UPDATE promises SET summary_enc = NULL;
  DELETE FROM push_events;
  VACUUM;"
ls -1t "$DIR"/aside-*.db | tail -n +4 | xargs -r rm -f
