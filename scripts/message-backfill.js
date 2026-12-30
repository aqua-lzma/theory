// One-off: backfill the local message cache from Discord history via REST.
// Creates its tables if the store predates them (hand-ALTER equivalent), then
// paginates every visible text channel newest-first and inserts page-batches.
// Idempotent: existing rows update when content changed (edits made while the
// bot was down get repaired on a re-run). Known gap: threads (forum/announcement
// thread types) are not backfilled — the cache covers regular channels only.
// Run while the bot is DOWN (it hammers the REST rate limit).
// Usage: npm run backfill-messages
import 'dotenv/config';
import { REST, Routes } from 'discord.js';
import { loadConfig } from '../src/config.js';
import { createLogger } from '../src/logger.js';
import { openDb } from '../src/db.js';
import { makeStore } from '../src/memory/store.js';

const log = createLogger(process.env.LOG_LEVEL || 'info');
const config = loadConfig();
if (!config.discordToken) {
  console.error('DISCORD_TOKEN is not set');
  process.exit(1);
}

const db = openDb(config.databasePath);
// Deploy-time hand-ALTER (idempotent): stores older than the message cache lack it.
db.exec(`
  CREATE TABLE IF NOT EXISTS messages (
    id TEXT PRIMARY KEY,
    channel_id TEXT NOT NULL,
    channel_name TEXT,
    author_id TEXT NOT NULL,
    author_name TEXT,
    content TEXT NOT NULL DEFAULT '',
    created_at TEXT NOT NULL,
    edited_at TEXT
  );
  CREATE INDEX IF NOT EXISTS idx_messages_channel ON messages (channel_id, id);
  CREATE INDEX IF NOT EXISTS idx_messages_author ON messages (author_id);
  CREATE INDEX IF NOT EXISTS idx_messages_created ON messages (created_at);
  CREATE VIRTUAL TABLE IF NOT EXISTS message_fts USING fts5(content, message_id UNINDEXED);
`);
const store = makeStore(db);

const rest = new REST({ version: '10' }).setToken(config.discordToken);
const channels = (await rest.get(Routes.guildChannels(config.guildId))).filter((c) => c.type === 0 || c.type === 5);
console.log(`channels: ${channels.length}`);

let total = 0;
for (const channel of channels) {
  let before = null;
  let seen = 0;
  for (;;) {
    const qs = new URLSearchParams({ limit: '100' }); // URLSearchParams — plain objects are silently ignored
    if (before) qs.set('before', before);
    let page;
    try {
      page = await rest.get(`${Routes.channelMessages(channel.id)}?${qs}`);
    } catch (err) {
      log.warn({ err: err.message, channel: channel.name }, 'backfill: channel fetch failed');
      break;
    }
    if (!page.length) break;
    const rows = page
      .filter((m) => m.author && m.timestamp)
      .map((m) => ({
        id: m.id,
        channel_id: channel.id,
        channel_name: channel.name,
        author_id: m.author.id,
        author_name: m.member?.nick || m.author.global_name || m.author.username || null,
        content: m.content || '',
        created_at: new Date(Date.parse(m.timestamp)).toISOString(),
      }));
    store.putMessages(rows); // one transaction per page
    seen += rows.length;
    total += rows.length;
    if (total % 500 < 100) console.log(`  ${channel.name}: ${seen} (total ${total})`);
    before = page[page.length - 1].id;
    if (page.length < 100) break;
  }
  console.log(`${channel.name}: done (${seen})`);
}
console.log(`backfilled ${total} messages; cache rows: ${store.messageCount()}`);
