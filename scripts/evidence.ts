/**
 * Measured results from the action log (PRD 21): latency with sample sizes, which
 * reply was chosen, and every miss. The log holds no message content.
 *
 *   node scripts/evidence.ts [path/to/aside.db]
 */
import { join } from 'node:path';
import { openDb } from '../apps/server/src/db/db.ts';
import { summarise, type ActionRow } from './lib/evidence.ts';

const path = process.argv[2] ?? join(import.meta.dirname, '..', 'data', 'aside.db');
const db = openDb(path);
const rows = db
  .prepare(
    `SELECT action, chip_kind AS kind, chip_index AS chipIndex, chips_source AS source, result,
       t_ingest AS ingest, t_ready AS ready, t_tap AS tap, t_tg_sent AS sent, created_at AS at
     FROM actions_log ORDER BY created_at`,
  )
  .all() as ActionRow[];
db.close();
console.log(summarise(rows));
