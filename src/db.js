// SQLite bootstrap. Single clean schema (per AGENTS.md: no legacy migrations in
// git — schema changes edit this file; on the server, rebuild the store from the
// import/audit scripts or hand-ALTER). All timestamps are ISO UTC strings written
// from JS (never datetime('now')) so Date.parse works on everything read back.
import Database from 'better-sqlite3';
import { mkdirSync } from 'node:fs';
import path from 'node:path';

const MIGRATIONS = [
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

  CREATE TABLE memory_users (
    memory_id INTEGER NOT NULL REFERENCES memories(id) ON DELETE CASCADE,
    user_id TEXT NOT NULL,
    username TEXT,
    nickname TEXT,
    PRIMARY KEY (memory_id, user_id)
  );
  CREATE INDEX idx_memory_users_user ON memory_users (user_id);

  CREATE TABLE user_aliases (
    user_id TEXT NOT NULL,
    alias_id TEXT NOT NULL,
    PRIMARY KEY (user_id, alias_id)
  );
  CREATE INDEX idx_user_aliases_alias ON user_aliases (alias_id);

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
    last_human_message_at TEXT,
    context_cleared_at TEXT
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

  -- Embeddings for semantic search + dreamer dedup. One vector per memory; model
  -- and dims are stored per row so a model swap can never mix vector spaces.
  -- Reference rows ([ref:*]) stay unvectorized — they are always in the prompt.
  CREATE TABLE memory_vecs (
    memory_id INTEGER PRIMARY KEY REFERENCES memories(id) ON DELETE CASCADE,
    model TEXT NOT NULL,
    dims INTEGER NOT NULL,
    vec BLOB NOT NULL,
    updated_at TEXT NOT NULL
  );

  -- Local message cache: the corpus for search_messages (FTS5) and the dream's
  -- friction window. Backfilled from REST at deploy time, kept current by the
  -- messageCreate/update/delete listeners. channel_name is denormalized so the
  -- dreamer can render #channel headers without a gateway client.
  CREATE TABLE messages (
    id TEXT PRIMARY KEY,
    channel_id TEXT NOT NULL,
    channel_name TEXT,
    author_id TEXT NOT NULL,
    author_name TEXT,
    content TEXT NOT NULL DEFAULT '',
    created_at TEXT NOT NULL,
    edited_at TEXT
  );
  CREATE INDEX idx_messages_channel ON messages (channel_id, id);
  CREATE INDEX idx_messages_channel_created ON messages (channel_id, created_at);
  CREATE INDEX idx_messages_author ON messages (author_id);
  CREATE INDEX idx_messages_created ON messages (created_at);
  CREATE VIRTUAL TABLE message_fts USING fts5(content, message_id UNINDEXED);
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
