// Applies the audit corrections produced by the opencode run auditors
// (data/audit-out-*.jsonl) to the memory store. Name resolution goes through
// the roster cache (data/import-roster.json) written by the import pass.
// Usage (on the deploy host): node scripts/apply-audit.js [files...]
import 'dotenv/config';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { loadConfig } from '../src/config.js';
import { createLogger } from '../src/logger.js';
import { openDb } from '../src/db.js';
import { makeStore } from '../src/memory/store.js';

const log = createLogger(process.env.LOG_LEVEL || 'info');
const config = loadConfig();
const store = makeStore(openDb(config.databasePath));

const dataDir = path.join(config.rootDir, 'data');
const files = process.argv.slice(2).length
  ? process.argv.slice(2)
  : ['audit-out-1.jsonl', 'audit-out-2.jsonl'].map((f) => path.join(dataDir, f));

const roster = new Map(
  Object.entries(JSON.parse(readFileSync(path.join(dataDir, 'import-roster.json'), 'utf8')))
);

// channel name -> id, parsed from the pinned [ref:channels] memory
const channelMap = new Map();
for (const row of store.listMemories({ scope: 'guild', limit: 100 })) {
  if (row.kind === 'reference' && row.content.startsWith('[ref:channels]')) {
    for (const line of row.content.split('\n').slice(1)) {
      const m = line.match(/#([^\s(]+)\s*\((\d+)\)/);
      if (m) channelMap.set(m[1].toLowerCase(), m[2]);
    }
  }
}

function resolveIds(about = []) {
  const ids = new Set();
  for (const name of about) {
    const key = String(name).toLowerCase().trim();
    if (/^\d{15,21}$/.test(key)) ids.add(key);
    else if (roster.has(key)) ids.add(roster.get(key));
  }
  return [...ids];
}

const corrections = [];
for (const file of files) {
  for (const line of readFileSync(file, 'utf8').split('\n')) {
    if (line.trim()) corrections.push(JSON.parse(line));
  }
}

const stats = { seen: corrections.length, person: 0, lore: 0, channel: 0, drop: 0, keep: 0, fixes: 0, unresolved: 0, missing: 0 };
for (const c of corrections) {
  const id = Number(c.id);
  const row = store.getMemory(id);
  if (!row) {
    stats.missing++;
    continue;
  }
  if (c.content_fix) {
    store.updateMemory(id, { content: c.content_fix });
    stats.fixes++;
  }
  switch (c.verdict) {
    case 'drop':
      store.deleteMemory(id);
      stats.drop++;
      break;
    case 'person': {
      const ids = resolveIds(c.about);
      store.setMemoryScope(id, 'guild', null);
      if (ids.length) store.setMemoryUsers(id, ids);
      else stats.unresolved++;
      stats.person++;
      break;
    }
    case 'lore':
      store.setMemoryScope(id, 'guild', null);
      store.setMemoryUsers(id, []);
      stats.lore++;
      break;
    case 'channel': {
      const cid = channelMap.get(String(c.channel_name || '').toLowerCase());
      store.setMemoryScope(id, 'channel', cid ?? null);
      store.setMemoryUsers(id, resolveIds(c.about));
      stats.channel++;
      break;
    }
    default:
      stats.keep++;
  }
}

log.info({ ...stats }, 'audit corrections applied');
console.log(JSON.stringify(stats, null, 2));
process.exit(0);
