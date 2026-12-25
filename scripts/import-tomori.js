// First-pass dreamer: classify + import every memory from the previous bot's
// Postgres dump (data/tomori-*.jsonl) into theory's SQLite store.
// - qwen classifies each memory (person / lore / channel / drop) and rewrites it
//   as a short third-person note
// - member names referenced by a memory are resolved to Discord ids via the guild
//   roster (REST with the bot token) and stored as memory tags, so tagged memories
//   only surface in context when those users are present
// Usage (on the deploy host): node scripts/import-tomori.js [--dry] [--limit N]
import 'dotenv/config';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { REST, Routes } from 'discord.js';
import { loadConfig } from '../src/config.js';
import { createLogger } from '../src/logger.js';
import { openDb } from '../src/db.js';
import { makeStore } from '../src/memory/store.js';
import { createLlm } from '../src/llm/client.js';

const argv = process.argv.slice(2);
const dry = argv.includes('--dry');
const limitIdx = argv.indexOf('--limit');
const limit = limitIdx > -1 ? Number(argv[limitIdx + 1]) : Infinity;

const log = createLogger(process.env.LOG_LEVEL || 'info');
const config = loadConfig();
const store = makeStore(openDb(config.databasePath));
const llm = createLlm({ config, store, log });

const dataDir = path.join(config.rootDir, 'data');
const readJsonl = (name) =>
  readFileSync(path.join(dataDir, name), 'utf8')
    .split('\n')
    .filter(Boolean)
    .map((l) => JSON.parse(l));

const serverMems = readJsonl('tomori-server-memories.jsonl');
const personalMems = readJsonl('tomori-personal-memories.jsonl');
const users = readJsonl('tomori-users.jsonl'); // { user_id (internal), user_disc_id }
const nicknames = readJsonl('tomori-nicknames.jsonl'); // { user_id, user_nickname }

const internalToDisc = new Map(users.map((u) => [String(u.user_id), u.user_disc_id]));

// --- guild roster via the bot token (REST): name -> discord id ---
const rest = new REST({ version: '10' }).setToken(config.discordToken);

async function fetchRoster() {
  const members = [];
  let after = null;
  for (;;) {
    const qs = new URLSearchParams({ limit: '1000' });
    if (after) qs.set('after', after);
    const page = await rest.get(`${Routes.guildMembers(config.guildId)}?${qs}`);
    members.push(...page);
    if (page.length < 1000) break;
    after = page[page.length - 1].user.id;
  }
  return members;
}

async function fetchTextChannels() {
  const channels = await rest.get(Routes.guildChannels(config.guildId));
  return channels.filter((c) => c.type === 0);
}

const roster = new Map(); // lowercased name -> discord id
function addName(name, discId) {
  if (name && discId) roster.set(String(name).toLowerCase(), discId);
}

// Hydration fallback: if the member list is unusable, resolve the ids we have
// from tomoridb via GET /users/{id}. Cached in data/import-roster.json.
const rosterCachePath = path.join(dataDir, 'import-roster.json');
function loadRosterCache() {
  try {
    for (const [name, id] of Object.entries(JSON.parse(readFileSync(rosterCachePath, 'utf8')))) {
      addName(name, id);
    }
    return true;
  } catch {
    return false;
  }
}
function saveRosterCache() {
  try {
    writeFileSync(rosterCachePath, JSON.stringify(Object.fromEntries(roster)));
  } catch {
    // cache is best-effort
  }
}
async function hydrateFromUserIds() {
  let added = 0;
  for (const [, disc] of internalToDisc) {
    try {
      const u = await rest.get(Routes.user(disc));
      const before = roster.size;
      addName(u.username, u.id);
      if (u.global_name) addName(u.global_name, u.id);
      if (roster.size > before) added++;
    } catch {
      // deleted / unknown user — skip
    }
  }
  log.info({ added, roster: roster.size }, 'roster hydrated from user ids');
}

for (const n of nicknames) {
  const disc = internalToDisc.get(String(n.user_id));
  if (disc) addName(n.user_nickname, disc);
}
const rosterReady = (async () => {
  if (loadRosterCache() && roster.size > 10) {
    log.info({ roster: roster.size }, 'roster loaded from cache');
    return;
  }
  try {
    const members = await fetchRoster();
    for (const m of members) {
      addName(m.user.username, m.user.id);
      if (m.user.global_name) addName(m.user.global_name, m.user.id);
      if (m.nick) addName(m.nick, m.user.id);
    }
    log.info({ roster: roster.size, members: members.length }, 'roster loaded');
  } catch (err) {
    log.warn({ err: err.message }, 'roster fetch failed — falling back to tomoridb user ids only');
  }
  if (roster.size < 10) await hydrateFromUserIds();
  saveRosterCache();
})();

const channelsReady = fetchTextChannels()
  .then((channels) => {
    const byName = new Map(channels.map((c) => [c.name.toLowerCase(), c.id]));
    log.info({ channels: byName.size }, 'channel map loaded');
    return byName;
  })
  .catch(() => new Map());

const CLASSIFIER_SYSTEM = `You are the memory-import subsystem of a Discord bot. You get ONE memory written by the previous bot, plus the names of Discord members that appear in its text. Decide what this memory actually is and rewrite it.

Respond with ONLY a JSON object:
{"about":["Name"],"kind":"person|lore|channel","channel":"#name-or-null","content":"cleaned note","drop":false}

- kind "person": the memory is about one or more specific members (their tastes, projects, behavior, drama, lore). List EVERY member it is about in "about", using names EXACTLY as given in the candidate list. Include a name only if that member is genuinely a subject of the memory.
- kind "lore": server-wide trivia, events, or running bits that are not about specific members as subjects.
- kind "channel": a storyline specific to one channel; set "channel" to that channel's name (without #).
- drop=true for junk: duplicates, trivial one-off chatter, reminders or meta-instructions aimed at the previous bot itself, tool documentation, anything not worth remembering long-term.
- content: short third-person note, max 200 characters. Keep member names as plain words. Drop timestamps unless crucial. Drop phrases like "treat as unverified" — just state the fact plainly.
- Never invent facts. Keep the original meaning.`;

function escapeRx(s) {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function findCandidates(content) {
  const found = [];
  for (const name of roster.keys()) {
    if (name.length < 3) continue;
    if (new RegExp(`(^|[^a-z0-9])${escapeRx(name)}([^a-z0-9]|$)`, 'i').test(content)) found.push(name);
    if (found.length >= 12) break;
  }
  return found;
}

// qwen3-style models may emit <think>…</think> reasoning before the JSON — strip it.
function stripThinking(text) {
  return String(text || '')
    .replace(/<think>[\s\S]*?<\/think>/gi, '')
    .replace(/<think>[\s\S]*$/i, '');
}

function parseJson(text) {
  const cleaned = stripThinking(text);
  const match = cleaned.match(/\{[\s\S]*\}/);
  if (!match) return null;
  try {
    return JSON.parse(match[0]);
  } catch {
    return null;
  }
}

async function classify(mem, hintName) {
  const content = String(mem.content || '').trim();
  const candidates = findCandidates(content);
  const parts = [`Memory: ${content}`];
  parts.push(
    candidates.length
      ? `Candidate members seen in the text: ${candidates.join(', ')}`
      : 'Candidate members seen in the text: (none)'
  );
  if (hintName) parts.push(`The previous bot associated this memory with member: @${hintName}`);
  parts.push('Produce the JSON now.');

  const res = await llm.chat({
    purpose: 'import',
    temperature: 0.2,
    maxTokens: 2000,
    extra: { reasoning: { enabled: false } },
    messages: [
      { role: 'system', content: CLASSIFIER_SYSTEM },
      { role: 'user', content: parts.join('\n') },
    ],
  });
  const raw = res.choices?.[0]?.message?.content || '';
  const parsed = parseJson(raw);
  if (!parsed) {
    log.warn(
      {
        raw: stripThinking(raw).slice(0, 200),
        finish: res.choices?.[0]?.finish_reason,
        completion: res.usage?.completion_tokens,
      },
      'unparseable classifier output'
    );
  }
  return parsed;
}

function resolveTagIds(aboutNames) {
  const ids = new Set();
  for (const name of aboutNames || []) {
    const id = roster.get(String(name).toLowerCase());
    if (id) ids.add(id);
  }
  return [...ids];
}

function normalize(content) {
  return String(content).toLowerCase().replace(/\s+/g, ' ').trim();
}

const seen = new Set();
const stats = { seen: 0, imported: 0, dropped: 0, unresolved: 0, invalid: 0, duplicates: 0 };
const examples = [];

async function importOne(mem, source) {
  stats.seen++;
  const content = String(mem.content || '').trim();
  if (!content) {
    stats.invalid++;
    return;
  }
  if (seen.has(normalize(content))) {
    stats.duplicates++;
    return;
  }

  const internal = mem.user_id != null ? String(mem.user_id) : null;
  const hintDisc = internal ? internalToDisc.get(internal) : null;
  const hintName = hintDisc
    ? [...roster.entries()].find(([, id]) => id === hintDisc)?.[0]
    : null;

  let cls;
  try {
    cls = await classify(mem, hintName);
  } catch (err) {
    log.warn({ source, err: err.message }, 'classify failed');
    stats.invalid++;
    return;
  }
  if (!cls || typeof cls.content !== 'string' || !cls.content.trim()) {
    stats.invalid++;
    return;
  }
  if (cls.drop) {
    stats.dropped++;
    return;
  }

  const clean = cls.content.trim().slice(0, 500);
  if (seen.has(normalize(clean))) {
    stats.duplicates++;
    return;
  }

  const tagIds = resolveTagIds(cls.about);
  const mentioned = cls.about || [];
  if (cls.kind === 'person' && !tagIds.length) {
    stats.unresolved++;
  }

  if (dry) {
    if (examples.length < 8) {
      examples.push({ source, kind: cls.kind, about: mentioned, tags: tagIds, content: clean });
    }
    stats.imported++;
    seen.add(normalize(clean));
    return;
  }

  seen.add(normalize(clean));
  if (cls.kind === 'channel' && typeof cls.channel === 'string') {
    const byName = await channelsReady;
    const cid = byName.get(cls.channel.toLowerCase().replace(/^#/, ''));
    if (cid) {
      store.writeMemory({
        scope: 'channel',
        channel_id: cid,
        content: clean,
        kind: 'observation',
        source: 'dream',
        user_ids: tagIds,
      });
      stats.imported++;
      return;
    }
    // unknown channel — fall through to guild lore
  }
  store.writeMemory({
    scope: 'guild',
    content: clean,
    kind: cls.kind === 'person' ? 'fact' : 'observation',
    source: 'dream',
    user_ids: tagIds,
  });
  stats.imported++;
}

async function main() {
  await rosterReady;
  const byName = await channelsReady;
  void byName;

  const dreamId = store.startDream();
  const queue = [
    ...serverMems.map((m) => ({ mem: m, source: 'server' })),
    ...personalMems.map((m) => ({ mem: m, source: 'personal' })),
  ].slice(0, Number.isFinite(limit) ? limit : Infinity);

  const CONCURRENCY = 3;
  let cursor = 0;
  async function worker() {
    while (cursor < queue.length) {
      const job = queue[cursor++];
      try {
        await importOne(job.mem, job.source);
      } catch (err) {
        log.warn({ source: job.source, err: err.message }, 'import failed');
        stats.invalid++;
      }
      if (stats.seen % 20 === 0) log.info({ ...stats }, 'import progress');
    }
  }
  await Promise.all(Array.from({ length: CONCURRENCY }, worker));

  const finalStats = { dry, ...stats };
  store.finishDream(dreamId, { import: finalStats });
  console.log(JSON.stringify({ ...finalStats, examples: dry ? examples : undefined }, null, 2));
}

main()
  .then(() => process.exit(0))
  .catch((err) => {
    console.error(err);
    process.exit(1);
  });
