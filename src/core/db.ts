import path from 'node:path';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import type { DatabaseSync as Db } from 'node:sqlite';
import { RUNTIME_DIR } from './paths.js';

// SQLite engine for the agent: a single embedded database file under the runtime
// directory, opened in WAL mode with foreign keys enforced. All access is synchronous.

// The node:sqlite builtin emits an ExperimentalWarning the first time it is loaded.
// This filter drops only that one notice (keeping stderr — the MCP JSON-RPC server's
// log channel — clean) and is installed before the module is loaded below.
const _emitWarning = process.emitWarning.bind(process);
process.emitWarning = ((warning: unknown, ...rest: unknown[]) => {
  const msg = typeof warning === 'string' ? warning : (warning as { message?: string })?.message ?? '';
  const type = typeof rest[0] === 'string' ? rest[0] : (rest[0] as { type?: string })?.type;
  if (type === 'ExperimentalWarning' && /SQLite/i.test(msg)) return;
  return (_emitWarning as (...a: unknown[]) => void)(warning, ...rest);
}) as typeof process.emitWarning;

// Load node:sqlite lazily via a synchronous require so the warning filter above is
// in place before the builtin is first evaluated (a static import would hoist ahead of it).
const _require = createRequire(import.meta.url);
function loadSqlite(): typeof import('node:sqlite') {
  return _require('node:sqlite') as typeof import('node:sqlite');
}

let _db: Db | null = null;

/** Open (once) and return the shared database handle, running pending migrations. */
export function getDb(): Db {
  if (_db) return _db;
  const { DatabaseSync } = loadSqlite();
  fs.mkdirSync(RUNTIME_DIR, { recursive: true });
  const db = new DatabaseSync(path.join(RUNTIME_DIR, 'seealpha.db'));
  db.exec('PRAGMA journal_mode = WAL');
  db.exec('PRAGMA foreign_keys = ON');
  db.exec('PRAGMA synchronous = NORMAL');
  runMigrations(db);
  _db = db;
  return db;
}

/** Run a function inside a single atomic transaction; rolls back on any error. */
export function tx<T>(fn: () => T): T {
  const db = getDb();
  db.exec('BEGIN');
  try {
    const r = fn();
    db.exec('COMMIT');
    return r;
  } catch (e) {
    try { db.exec('ROLLBACK'); } catch { /* ignore secondary rollback failure */ }
    throw e;
  }
}

const SCHEMA_V1 = `
CREATE TABLE IF NOT EXISTS chats (
  chat_id      TEXT PRIMARY KEY,
  name         TEXT NOT NULL DEFAULT '',
  chat_type    TEXT,
  chat_mode    TEXT,
  external     INTEGER NOT NULL DEFAULT 0,
  tenant_key   TEXT,
  lark_profile TEXT,
  first_seen   INTEGER NOT NULL DEFAULT (unixepoch()),
  updated_at   INTEGER NOT NULL DEFAULT (unixepoch())
);

CREATE TABLE IF NOT EXISTS messages (
  message_id        TEXT PRIMARY KEY,
  chat_id           TEXT NOT NULL REFERENCES chats(chat_id),
  sender_open_id    TEXT NOT NULL DEFAULT '',
  sender_id_type    TEXT,
  sender_type       TEXT,
  sender_tenant_key TEXT,
  sender_name       TEXT NOT NULL DEFAULT '',
  msg_type          TEXT NOT NULL DEFAULT 'text',
  text              TEXT NOT NULL DEFAULT '',
  mentions          TEXT NOT NULL DEFAULT '[]',
  thread_id         TEXT,
  thread_message_position INTEGER,
  message_position  INTEGER,
  create_time       INTEGER NOT NULL DEFAULT 0,
  updated           INTEGER NOT NULL DEFAULT 0,
  deleted           INTEGER NOT NULL DEFAULT 0,
  raw               TEXT,
  collected_at      INTEGER NOT NULL DEFAULT (unixepoch())
);
CREATE INDEX IF NOT EXISTS idx_messages_chat_time ON messages(chat_id, create_time DESC);
CREATE INDEX IF NOT EXISTS idx_messages_sender ON messages(sender_open_id, create_time DESC);
CREATE INDEX IF NOT EXISTS idx_messages_thread ON messages(thread_id, thread_message_position) WHERE thread_id IS NOT NULL;

CREATE VIRTUAL TABLE IF NOT EXISTS messages_fts USING fts5(
  text,
  message_id UNINDEXED,
  chat_id UNINDEXED,
  content=messages,
  content_rowid=rowid,
  tokenize='trigram'
);
CREATE TRIGGER IF NOT EXISTS messages_ai AFTER INSERT ON messages BEGIN
  INSERT INTO messages_fts(rowid, text, message_id, chat_id) VALUES (new.rowid, new.text, new.message_id, new.chat_id);
END;
CREATE TRIGGER IF NOT EXISTS messages_ad AFTER DELETE ON messages BEGIN
  INSERT INTO messages_fts(messages_fts, rowid, text, message_id, chat_id) VALUES ('delete', old.rowid, old.text, old.message_id, old.chat_id);
END;
CREATE TRIGGER IF NOT EXISTS messages_au AFTER UPDATE ON messages BEGIN
  INSERT INTO messages_fts(messages_fts, rowid, text, message_id, chat_id) VALUES ('delete', old.rowid, old.text, old.message_id, old.chat_id);
  INSERT INTO messages_fts(rowid, text, message_id, chat_id) VALUES (new.rowid, new.text, new.message_id, new.chat_id);
END;

CREATE TABLE IF NOT EXISTS profiles (
  open_id    TEXT PRIMARY KEY,
  name       TEXT NOT NULL DEFAULT '',
  ap_balance INTEGER NOT NULL DEFAULT 0,
  first_seen INTEGER NOT NULL DEFAULT (unixepoch()),
  last_seen  INTEGER NOT NULL DEFAULT (unixepoch())
);

CREATE TABLE IF NOT EXISTS ap_ledger (
  id             INTEGER PRIMARY KEY AUTOINCREMENT,
  user_open_id   TEXT NOT NULL REFERENCES profiles(open_id),
  delta          INTEGER NOT NULL,
  reason         TEXT NOT NULL DEFAULT '',
  ref_message_id TEXT,
  created_at     INTEGER NOT NULL DEFAULT (unixepoch())
);
CREATE INDEX IF NOT EXISTS idx_ledger_user ON ap_ledger(user_open_id, created_at);

CREATE TABLE IF NOT EXISTS badges (
  badge_id    TEXT PRIMARY KEY,
  name        TEXT NOT NULL,
  description TEXT NOT NULL DEFAULT '',
  emoji       TEXT NOT NULL DEFAULT '',
  created_at  INTEGER NOT NULL DEFAULT (unixepoch())
);

CREATE TABLE IF NOT EXISTS user_badges (
  user_open_id TEXT NOT NULL REFERENCES profiles(open_id),
  badge_id     TEXT NOT NULL REFERENCES badges(badge_id),
  awarded_at   INTEGER NOT NULL DEFAULT (unixepoch()),
  ref          TEXT,
  PRIMARY KEY (user_open_id, badge_id)
);

CREATE TABLE IF NOT EXISTS activities (
  id             INTEGER PRIMARY KEY AUTOINCREMENT,
  type           TEXT NOT NULL,
  actor_open_id  TEXT,
  chat_id        TEXT,
  ref_message_id TEXT,
  payload        TEXT,
  created_at     INTEGER NOT NULL DEFAULT (unixepoch())
);
CREATE INDEX IF NOT EXISTS idx_activities_actor ON activities(actor_open_id, created_at);
CREATE INDEX IF NOT EXISTS idx_activities_type ON activities(type, created_at);
`;

const SCHEMA_V2 = `
ALTER TABLE profiles ADD COLUMN level INTEGER NOT NULL DEFAULT 1;
CREATE INDEX IF NOT EXISTS idx_messages_sender_time ON messages(sender_open_id, create_time DESC);
CREATE INDEX IF NOT EXISTS idx_activities_actor_type ON activities(actor_open_id, type, created_at DESC);
INSERT OR IGNORE INTO badges(badge_id, name, description, emoji) VALUES ('first_contact', '初次见面', '第一次和我互动', '👋');
`;

const SCHEMA_V3 = `
CREATE TABLE IF NOT EXISTS checkins (
  id           INTEGER PRIMARY KEY AUTOINCREMENT,
  user_open_id TEXT NOT NULL REFERENCES profiles(open_id),
  checkin_date TEXT NOT NULL,
  ap_awarded   INTEGER NOT NULL DEFAULT 0,
  created_at   INTEGER NOT NULL DEFAULT (unixepoch()),
  UNIQUE(user_open_id, checkin_date)
);
CREATE INDEX IF NOT EXISTS idx_checkins_user ON checkins(user_open_id, checkin_date DESC);
`;

// Error ledger: every kimi/agent failure is recorded here (classification, exit metadata, whether
// self-heal kicked in). Powers the background janitor's threshold alerts and `agent doctor`.
const SCHEMA_V4 = `
CREATE TABLE IF NOT EXISTS errors (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  corr_id     TEXT,
  soul        TEXT,
  chat_id     TEXT,
  source      TEXT,
  kind        TEXT NOT NULL DEFAULT 'unknown',
  summary     TEXT NOT NULL DEFAULT '',
  exit_code   INTEGER,
  signal      TEXT,
  duration_ms INTEGER,
  attempt     INTEGER NOT NULL DEFAULT 1,
  healed      INTEGER NOT NULL DEFAULT 0,
  postmortem  TEXT,
  created_at  INTEGER NOT NULL DEFAULT (unixepoch())
);
CREATE INDEX IF NOT EXISTS idx_errors_time ON errors(created_at DESC);
CREATE INDEX IF NOT EXISTS idx_errors_chat_time ON errors(chat_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_errors_kind_time ON errors(kind, created_at DESC);
`;

// In-flight LLM replies, persisted so a worker restart (hot-reload / crash) that interrupts a reply
// can recover: clear the orphaned "thinking" reaction, refund the charged AP, and re-run the answer.
// A row exists only while a reply is being generated; it is deleted the moment the reply is sent
// (success OR handled error), so on startup any leftover rows are exactly the interrupted ones.
const SCHEMA_V5 = `
CREATE TABLE IF NOT EXISTS pending_replies (
  id             INTEGER PRIMARY KEY AUTOINCREMENT,
  agent_id       TEXT NOT NULL,
  channel        TEXT NOT NULL,
  chat_id        TEXT NOT NULL,
  message_id     TEXT,
  session_key    TEXT NOT NULL DEFAULT '',
  sender_open_id TEXT,
  text           TEXT NOT NULL DEFAULT '',
  reaction_id    TEXT,
  ap_spent       INTEGER NOT NULL DEFAULT 0,
  attempts       INTEGER NOT NULL DEFAULT 0,
  created_at     INTEGER NOT NULL DEFAULT (unixepoch())
);
CREATE INDEX IF NOT EXISTS idx_pending_agent ON pending_replies(agent_id, channel);
`;

// Event system (management-game events): an event = a base image + overlaid text + markdown caption,
// sent to a group (global) or a person (personal / P2P). Each fire is recorded with its send status
// and the resulting feishu message_id, so a later feature can tally reactions on it.
//   event_types      — event definitions (base image + overlay/render config + markdown templates)
//   event_dispatches — one row per fire: payload, status (pending/sent/failed), message_id
//   event_reactions  — reserved: reactions harvested on a dispatched message (filled by a later sync)
const SCHEMA_V6 = `
CREATE TABLE IF NOT EXISTS event_types (
  event_type_id  TEXT PRIMARY KEY,
  title          TEXT NOT NULL DEFAULT '',
  description    TEXT NOT NULL DEFAULT '',
  scope          TEXT NOT NULL DEFAULT 'global',
  target_chat_id TEXT,
  base_image     TEXT,
  render_config  TEXT,
  enabled        INTEGER NOT NULL DEFAULT 1,
  created_at     INTEGER NOT NULL DEFAULT (unixepoch()),
  updated_at     INTEGER NOT NULL DEFAULT (unixepoch())
);

CREATE TABLE IF NOT EXISTS event_dispatches (
  id             INTEGER PRIMARY KEY AUTOINCREMENT,
  event_type_id  TEXT NOT NULL,
  trigger_reason TEXT NOT NULL DEFAULT '',
  scope          TEXT NOT NULL DEFAULT 'global',
  actor_open_id  TEXT,
  target         TEXT,
  rendered_image TEXT,
  payload        TEXT,
  status         TEXT NOT NULL DEFAULT 'pending',
  message_id     TEXT,
  error_msg      TEXT,
  created_at     INTEGER NOT NULL DEFAULT (unixepoch()),
  sent_at        INTEGER
);
CREATE INDEX IF NOT EXISTS idx_event_dispatches_type ON event_dispatches(event_type_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_event_dispatches_actor ON event_dispatches(actor_open_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_event_dispatches_status ON event_dispatches(status, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_event_dispatches_message ON event_dispatches(message_id) WHERE message_id IS NOT NULL;

CREATE TABLE IF NOT EXISTS event_reactions (
  id              INTEGER PRIMARY KEY AUTOINCREMENT,
  dispatch_id     INTEGER NOT NULL,
  message_id      TEXT NOT NULL,
  reactor_open_id TEXT NOT NULL,
  emoji_type      TEXT NOT NULL,
  reacted_at      INTEGER NOT NULL DEFAULT (unixepoch()),
  UNIQUE(dispatch_id, reactor_open_id, emoji_type)
);
CREATE INDEX IF NOT EXISTS idx_event_reactions_dispatch ON event_reactions(dispatch_id);
`;

// Per-event scheduling state for the timed+random trigger engine. One row per scheduled event,
// tracking when it was last *rolled* (so a weekly cadence doesn't re-roll daily) and when it last
// actually *fired*. last_outcome is 'fired' / 'missed' (dice failed) / 'skipped' (prepare aborted).
const SCHEMA_V7 = `
CREATE TABLE IF NOT EXISTS event_schedule_state (
  event_type_id TEXT PRIMARY KEY,
  last_eval_at  INTEGER,
  last_fire_at  INTEGER,
  last_outcome  TEXT
);
`;

// next_fire_at: a planned within-window fire time (unix seconds) that's been scheduled for the
// current logical day but hasn't rolled yet. Persisted so a supervisor restart re-arms the same
// instant instead of re-randomising or double-firing. Cleared (NULL) once the roll resolves.
const SCHEMA_V8 = `
ALTER TABLE event_schedule_state ADD COLUMN next_fire_at INTEGER;
`;

// Member directory: every person seen in a monitored chat's roster (internal AND external), captured
// even if they never sent a message. Kept SEPARATE from profiles on purpose — profiles is the
// gamification table (the daily AP floor reset tops every profile up), so dumping the whole community
// roster there would hand AP to non-participants. `present` flags current membership; rows are never
// deleted (a member who leaves is kept with present=0 in case they return).
const SCHEMA_V9 = `
CREATE TABLE IF NOT EXISTS chat_members (
  chat_id    TEXT NOT NULL,
  open_id    TEXT NOT NULL,
  name       TEXT NOT NULL DEFAULT '',
  present    INTEGER NOT NULL DEFAULT 1,
  first_seen INTEGER NOT NULL DEFAULT (unixepoch()),
  last_seen  INTEGER NOT NULL DEFAULT (unixepoch()),
  PRIMARY KEY (chat_id, open_id)
);
CREATE INDEX IF NOT EXISTS idx_chat_members_open ON chat_members(open_id);
`;

// Operational time-series of the periodic (≈5-min) member roster sync. One row per sync round,
// aggregated across all monitored chats: the in-group head-count (present_total, summed per chat so
// a member in N chats counts N times — mirrors the "在群合计" log line), this round's joined/left/
// renamed deltas, the cumulative distinct roster size (roster_total = directoryStats().distinct), and
// the (open_id, name) detail of each joiner/leaver/renamer as a "(ou, name),(ou, name)" string.
// Powers ops analytics. Historical rounds are backfilled from logs (counts only; per-person detail is
// left empty for those). synced_at is UNIQUE so backfill is idempotent and never double-records a round.
const SCHEMA_V10 = `
CREATE TABLE IF NOT EXISTS member_sync_rounds (
  id             INTEGER PRIMARY KEY AUTOINCREMENT,
  synced_at      INTEGER NOT NULL,
  chat_count     INTEGER NOT NULL DEFAULT 0,
  present_total  INTEGER NOT NULL DEFAULT 0,
  joined_count   INTEGER NOT NULL DEFAULT 0,
  left_count     INTEGER NOT NULL DEFAULT 0,
  renamed_count  INTEGER NOT NULL DEFAULT 0,
  roster_total   INTEGER NOT NULL DEFAULT 0,
  joined_detail  TEXT NOT NULL DEFAULT '',
  left_detail    TEXT NOT NULL DEFAULT '',
  renamed_detail TEXT NOT NULL DEFAULT '',
  source         TEXT NOT NULL DEFAULT 'live',
  created_at     INTEGER NOT NULL DEFAULT (unixepoch())
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_member_sync_rounds_at ON member_sync_rounds(synced_at);
`;

// Deduped current head-counts (distinct open_ids present RIGHT NOW; a member in N chats counts once),
// as opposed to present_total which sums per-chat rosters, and roster_total which counts distinct
// EVER-seen (including leavers). All three are recorded for live rounds and left 0 for backfilled
// rounds (the historical logs never carried them):
//   present_distinct — distinct present across ALL monitored chats
//   present_internal — distinct present in INTERNAL chats (chats.external = 0)
//   present_external — distinct present in EXTERNAL chats (chats.external = 1)
// internal + external can exceed present_distinct: someone in both an internal and an external chat
// is counted once in each category but once overall.
const SCHEMA_V11 = `
ALTER TABLE member_sync_rounds ADD COLUMN present_distinct INTEGER NOT NULL DEFAULT 0;
ALTER TABLE member_sync_rounds ADD COLUMN present_internal INTEGER NOT NULL DEFAULT 0;
ALTER TABLE member_sync_rounds ADD COLUMN present_external INTEGER NOT NULL DEFAULT 0;
`;

// dissolved_at: stamped (unix seconds) when we mark a monitored chat INACTIVE — either dissolved
// (Feishu 232009) or sustained-inaccessible (we were kicked / lost permission). NULL = active. Once set,
// the poll loop stops, the member sync skips it, and rediscovery won't blindly re-listen — so a vanished
// or inaccessible group stops spamming errors on every poll/sync. (Name kept for migration stability;
// inactive_reason below says which case it is.)
const SCHEMA_V12 = `
ALTER TABLE chats ADD COLUMN dissolved_at INTEGER;
`;

// inactive_reason: why a chat was marked inactive — 'dissolved' (232009, permanent) or 'inaccessible'
// (kicked out / no permission, possibly recoverable). Drives both reporting (agent doctor) and resume:
// an 'inaccessible' chat that reappears in live discovery (we were re-added) is reactivated, while a
// 'dissolved' one stays skipped. NULL when the chat is active.
const SCHEMA_V13 = `
ALTER TABLE chats ADD COLUMN inactive_reason TEXT;
`;

/** Apply ordered, idempotent schema migrations tracked in schema_migrations. */
function runMigrations(db: Db): void {
  db.exec(`CREATE TABLE IF NOT EXISTS schema_migrations (
    version INTEGER PRIMARY KEY,
    description TEXT NOT NULL,
    applied_at INTEGER NOT NULL DEFAULT (unixepoch())
  )`);
  const applied = new Set<number>(
    (db.prepare('SELECT version FROM schema_migrations').all() as Array<{ version: number }>).map((r) => r.version)
  );
  const migrations: Array<{ version: number; description: string; sql: string }> = [
    { version: 1, description: 'core schema', sql: SCHEMA_V1 },
    { version: 2, description: 'level, lookup indexes, seed badges', sql: SCHEMA_V2 },
    { version: 3, description: 'daily checkin records', sql: SCHEMA_V3 },
    { version: 4, description: 'agent error ledger', sql: SCHEMA_V4 },
    { version: 5, description: 'pending replies for restart recovery', sql: SCHEMA_V5 },
    { version: 6, description: 'event system (types/dispatches/reactions)', sql: SCHEMA_V6 },
    { version: 7, description: 'event schedule state (timed+random triggers)', sql: SCHEMA_V7 },
    { version: 8, description: 'event schedule planned fire time (within-window)', sql: SCHEMA_V8 },
    { version: 9, description: 'chat member directory (roster sync, internal+external)', sql: SCHEMA_V9 },
    { version: 10, description: 'member sync round time-series (ops analytics)', sql: SCHEMA_V10 },
    { version: 11, description: 'member sync round deduped present counts (all/internal/external)', sql: SCHEMA_V11 },
    { version: 12, description: 'chats.dissolved_at (stop polling dissolved chats)', sql: SCHEMA_V12 },
    { version: 13, description: 'chats.inactive_reason (dissolved vs inaccessible)', sql: SCHEMA_V13 },
  ];
  for (const m of migrations) {
    if (applied.has(m.version)) continue;
    db.exec(m.sql);
    db.prepare('INSERT INTO schema_migrations(version, description) VALUES (?, ?)').run(m.version, m.description);
  }
}
