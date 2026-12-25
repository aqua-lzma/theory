// One-off: write pinned reference memories for the current channel list and emoji
// names. The dreamer diffs reality against these each pass (new/deleted channels,
// new emojis with vision descriptions) and rewrites them in place.
// Usage (on the deploy host): node scripts/seed-server-facts.js
import 'dotenv/config';
import { REST, Routes } from 'discord.js';
import { loadConfig } from '../src/config.js';
import { createLogger } from '../src/logger.js';
import { openDb } from '../src/db.js';
import { makeStore } from '../src/memory/store.js';

const log = createLogger(process.env.LOG_LEVEL || 'info');
const config = loadConfig();
const store = makeStore(openDb(config.databasePath));
const rest = new REST({ version: '10' }).setToken(config.discordToken);

export function chunkRef(marker, items, size = 1800) {
  const chunks = [];
  let cur = [];
  let len = 0;
  for (const item of items) {
    if (len + item.length + 1 > size && cur.length) {
      chunks.push(cur);
      cur = [];
      len = 0;
    }
    cur.push(item);
    len += item.length + 1;
  }
  if (cur.length || !chunks.length) chunks.push(cur);
  return chunks.map((items2, i) => ({
    content: `${marker} part ${i + 1}/${chunks.length}\n${items2.join(' ')}`,
  }));
}

export function writeReference(store, marker, items) {
  // replace any previous rows carrying this marker, then write fresh pinned rows
  for (const row of store.listMemories({ scope: 'guild', limit: 100 })) {
    if (row.kind === 'reference' && row.content.startsWith(marker)) store.deleteMemory(row.id);
  }
  let written = 0;
  for (const { content } of chunkRef(marker, items)) {
    store.writeMemory({ scope: 'guild', content, kind: 'reference', source: 'dream', pinned: true });
    written++;
  }
  return written;
}

const channels = (await rest.get(Routes.guildChannels(config.guildId)))
  .filter((c) => c.type === 0)
  .sort((a, b) => a.rawPosition - b.rawPosition)
  .map((c) => `#${c.name} (${c.id})`);
const emojis = (await rest.get(Routes.guildEmojis(config.guildId)))
  .map((e) => `:${e.name}:`)
  .sort();

const c = writeReference(store, '[ref:channels]', channels);
const e = writeReference(store, '[ref:emojis]', emojis);
log.info({ channels: channels.length, emojiChunks: e, channelChunks: c }, 'server facts seeded');
console.log(JSON.stringify({ channels: channels.length, emojis: emojis.length, rows: c + e }, null, 2));
process.exit(0);
