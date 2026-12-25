// SQLite bootstrap. All timestamps are ISO-8601 UTC strings written from JS
// (never datetime('now')) so Date.parse works on everything we read back.
import Database from 'better-sqlite3';
import { mkdirSync } from 'node:fs';
import path from 'node:path';

const MIGRATIONS = [
  // 001 — initial schema
  `
  CREATE TABLE memories (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    scope TEXT NOT NULL CHECK (scope IN ('guild', 'user', 'channel')),
    user_id TEXT,
    channel_id TEXT,
    kind TEXT NOT NULL DEFAULT 'fact',
    content TEXT NOT NULL,
    source TEXT NOT NULL DEFAULT 'model',
    strength REAL NOT NULL DEFAULT 1.0,
    pinned INTEGER NOT NULL DEFAULT 0,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    last_hit_at TEXT NOT NULL
  );
  CREATE INDEX idx_memories_scope_user ON memories (scope, user_id);
  CREATE INDEX idx_memories_scope_channel ON memories (scope, channel_id);

  CREATE TABLE users (
    user_id TEXT PRIMARY KEY,
    username TEXT,
    display_name TEXT,
    avatar_url TEXT,
    first_seen TEXT NOT NULL,
    last_seen TEXT NOT NULL
  );

  CREATE TABLE channel_state (
    channel_id TEXT PRIMARY KEY,
    last_bot_message_at TEXT,
    last_human_message_at TEXT
  );

  CREATE TABLE llm_calls (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    at TEXT NOT NULL,
    purpose TEXT,
    trigger TEXT,
    model TEXT,
    prompt_tokens INTEGER,
    completion_tokens INTEGER,
    total_tokens INTEGER,
    cost REAL,
    duration_ms INTEGER
  );

  CREATE TABLE dream_log (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    started_at TEXT NOT NULL,
    finished_at TEXT,
    stats_json TEXT
  );
  `,
  // 002 — multi-user memory tags: a memory can reference several users; tagged
  // memories only surface in context when one of those users is in the window.
  `
  CREATE TABLE memory_users (
    memory_id INTEGER NOT NULL REFERENCES memories(id) ON DELETE CASCADE,
    user_id TEXT NOT NULL,
    PRIMARY KEY (memory_id, user_id)
  );
  CREATE INDEX idx_memory_users_user ON memory_users (user_id);
  `,
  // 003 — identity links: alts/renames, stored symmetrically. Presence checks and
  // tag writes expand through these so memories follow the person, not the account.
  `
  CREATE TABLE user_aliases (
    user_id TEXT NOT NULL,
    alias_id TEXT NOT NULL,
    PRIMARY KEY (user_id, alias_id)
  );
  CREATE INDEX idx_user_aliases_alias ON user_aliases (alias_id);
  `,
  // 004 — tags carry id + username + nickname directly (denormalized from the
  // member directory; the dream's sync sweep updates them on renames).
  `
  ALTER TABLE memory_users ADD COLUMN username TEXT;
  ALTER TABLE memory_users ADD COLUMN nickname TEXT;
  UPDATE memory_users SET
    username = (SELECT u.username FROM users u WHERE u.user_id = memory_users.user_id),
    nickname = (SELECT u.display_name FROM users u WHERE u.user_id = memory_users.user_id);
  `,
];

export function openDb(dbPath) {
  if (dbPath !== ':memory:') mkdirSync(path.dirname(dbPath), { recursive: true });
  const db = new Database(dbPath);
  db.pragma('journal_mode = WAL');
  migrate(db);
  return db;
}

function migrate(db) {
  const current = db.pragma('user_version', { simple: true });
  for (let v = current; v < MIGRATIONS.length; v++) {
    db.transaction(() => {
      db.exec(MIGRATIONS[v]);
      db.pragma(`user_version = ${v + 1}`);
    })();
  }
}
