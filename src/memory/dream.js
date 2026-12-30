// Dreaming: periodic consolidation of the memory STORE — the dream reads a bounded
// friction window (recent cached messages since the last dream) for its
// retrospective pass, and diffs world state (channels, emojis) against its
// reference memories: new/deleted channels become lore, new emojis get vision
// descriptions. Two single-shot model calls per dream, no tool loop:
//   1. the librarian reviews memories changed since the last dream + a rotating
//      curate slice of the pool + over-long rows, and emits structural ops;
//   2. the retrospective mines the friction window for recurring corrections of
//      the bot's behavior and emits write/delete/merge ops.
// The parser and op applier are exported pure for testing.
import { REST, Routes } from 'discord.js';
import { diffWorld } from './reference.js';
import { formatTranscript } from '../discord/transcript.js';

const nowIso = () => new Date().toISOString();

const DREAM_SYSTEM = `You are the memory subsystem of a Discord bot. You will be given the memory entries that changed since the last dream (with ids), a rotating curate slice of the memory pool, and memories that are unusually long. Your job: keep the memory store small, accurate and useful. The store is for DURABLE lore — ongoing traits, grudges, bits, relationships, server facts. It is not a chat diary.

Respond with ONLY a JSON object of this shape:
{"ops":[{"type":"..."}]}

Allowed ops:
- {"type":"merge","ids":[1,2],"content":"..."} — several memories say the same thing; replace them with one better memory (the first id survives).
- {"type":"delete","ids":[3]} — wrong, outdated, or ONE-OFF CONVERSATION RECAPS: day digests and single-moment chatter with no lasting relevance get deleted. When in doubt between keeping and deleting a one-off, delete it.
- {"type":"decay","ids":[4]} — still true but not important right now; it will fade over time.
- {"type":"promote","ids":[5]} — a recurring, important fact about a person or the server; moves to long-term guild memory.
- {"type":"compress","ids":[7],"content":"..."} — a memory over 250 characters is bloated; replace it with a tighter version of the same content. Keep every distinct fact, keep names and dates verbatim, plain third-person notes — not telegraphic shorthand.
- {"type":"tag","ids":[7],"user_ids":["123"]} — the memory's text names a person it is not tagged with; attach the tag so the memory surfaces when that person is present. Tags are added, never removed.

Rules:
- Never invent facts that are not supported by the memories given.
- Prefer fewer, well-written memories over many small ones. A healthy pass is net-neutral or net-shrinking — never mint new facts.
- Write memories as short third-person notes: "likes cheap instant ramen", "organizes the monthly game night".
- The == CURATE == slice is a quality pass over rows you would otherwise never revisit: merge duplicates into one canonical memory, tighten wording into present-tense operational language ("X uses Y", not "X was changed to Y"), and consolidate one person's scattered traits into fewer, better notes. Delete a curate-row only when a better memory preserves its information; standalone low-value rows stay.
- The == DUPLICATE PAIRS == section lists statistically near-identical memories. Merge each real duplicate into one canonical memory that preserves every distinct detail — but skip pairs that merely share a topic; similarity is a candidate list, not a verdict.
- The == TAG REPAIR == section lists memories whose text names a person they are not tagged with. Issue tag ops for the ones that are genuinely about that person; a passing name mention is not ownership.
- Uncertainty never justifies deleting genuine lore: if the evidence is insufficient, decay instead. Being ruthless is reserved for one-off recaps.
- Do not rewrite memories that are already fine — but be ruthless about one-off recaps.
- The STORE section shows current usage vs per-scope caps. When a scope is over cap, deleting down to cap is part of the job: pick the least valuable entries in that scope.`;

const RETRO_SYSTEM = `You are the retrospective learning agent for a Discord bot. You receive a pre-rendered window of recent channel messages since the last dream. You learn only from recurring friction moments where members corrected, re-explained, or pushed back on the bot's behavior — a moment a future bot session should learn from.

Fire on: someone correcting a mistake the bot made, repeating an instruction the bot didn't follow, telling the bot to stop or revert an unwanted action, or showing frustration at repeated bot behavior. Lines marked [you] are the bot's own messages.

Do NOT fire on: a normal request or question; someone changing their own mind or fixing their own earlier message; a calm one-off "do X instead". The words no, not, error, fail or wrong inside an otherwise-normal sentence are not friction.

Rules:
1. Pattern, not one-off: extract only recurring behavior that is likely to happen again. Zero learnings is fine.
2. Distill, do not transcribe: never quote anyone, never include dates, never preserve anger. Describe trigger conditions directly — no quotation marks at all, not even around illustrative trigger words.
3. Root cause + correction: each learning must tell the bot what to do differently next time.
4. The existing-lore list is there so you do not re-write what the store already knows — never write a memory that duplicates it. Never invent facts the window does not support.
5. Uncertainty never justifies deleting a memory: only delete when the window clearly contradicts it.

Respond with ONLY a JSON object of this shape:
{"ops":[{"type":"..."}]}

Allowed ops:
- {"type":"write","scope":"guild","content":"..."} — a durable lesson about the bot's behavior in this server, short third-person note ("does not explain jokes when asked — that kills the bit").
- {"type":"write","scope":"user","content":"...","user_ids":["123"]} — a durable lesson about a specific person; user_ids are the Discord ids from the transcript lines.
- {"type":"delete","ids":[3]} — a memory the window clearly contradicts.
- {"type":"merge","ids":[1,2],"content":"..."} — two memories say the same thing (first id survives).

Content must stay under 1000 characters.`;

const CURATE_ROTATION = ['guild', 'channel', 'user'];
const LONG_MEMORY_MIN = 250;
const LONG_MEMORY_LIMIT = 20;
// The friction window: messages since the last dream, at most these many, each
// message capped in chars, whole window capped in chars — the retro call reads it.
const FRICTION_MAX_MESSAGES = 300;
const FRICTION_MSG_CHARS = 200;
const FRICTION_WINDOW_CHARS = 24_000;

// Rotation cursor: which scope the curate slice covers this dream. Pure for tests.
export function nextCurateScope(lastScope) {
  const idx = CURATE_ROTATION.indexOf(lastScope);
  return CURATE_ROTATION[(idx + 1) % CURATE_ROTATION.length];
}

// Does content actually name this person? Pure for tests. Two ways to match:
// (a) the display name appears with word boundaries; (b) a content word (>=3
// chars) is a name-prefix or the name is a word-prefix — handles nicknames
// (Lil -> lilia) and decorated handles (Op7 -> op7-massreportedMutedTilNov9,
// rue -> rue____). Names under 3 chars never match.
export function mentionsName(content, name) {
  const n = String(name || '').toLowerCase();
  if (!n || n.length < 3) return false;
  const lower = String(content || '').toLowerCase();
  const at = lower.indexOf(n);
  if (at !== -1) {
    const before = at > 0 ? lower[at - 1] : ' ';
    const after = at + n.length < lower.length ? lower[at + n.length] : ' ';
    if (!/[\p{L}\p{N}_]/u.test(before) && !/[\p{L}\p{N}_]/u.test(after)) return true;
  }
  // prefix-family match on content words: a content word extending into the name
  // (nickname), or the name extending into a word only via decoration (not letters)
  const words = lower.split(/[^\p{L}\p{N}_]+/u).filter((w) => w.length >= 3);
  return words.some((w) => {
    if (n.startsWith(w)) return true;
    if (w.startsWith(n)) {
      const next = w[n.length];
      return next !== undefined && !/[\p{L}]/u.test(next); // rue____ yes, aquarium no
    }
    return false;
  });
}

// Tag repair candidates: rows whose text names a directory member not among their
// tags. Pure for tests. rows: [{id, content, users}]; directory: [{user_id,
// display_name}]. Returns [{ id, userId, name, content }] — earliest mention wins,
// one suggestion per row.
export function findUntaggedMentions(rows, directory) {
  const out = [];
  const names = directory.filter((u) => u.display_name);
  for (const row of rows || []) {
    const tagged = new Set(row.users || []);
    const lower = String(row.content || '').toLowerCase();
    let best = null;
    for (const u of names) {
      if (tagged.has(u.user_id)) continue;
      const at = lower.indexOf(u.display_name.toLowerCase());
      const hitAt = at !== -1 ? at : Number.MAX_SAFE_INTEGER;
      if (!mentionsName(row.content, u.display_name)) continue;
      if (!best || hitAt < best.at) best = { at: hitAt, u };
    }
    if (best) out.push({ id: row.id, userId: best.u.user_id, name: best.u.display_name, content: row.content });
  }
  return out;
}

export async function runDream({ config, log, llm, store, embedder = null }) {
  // Re-embed rows whose content changed (dream ops + world-diff writes). Absorbed
  // rows cascade their vectors away inside store.deleteMemory; promote/decay keep
  // their vectors (content unchanged).
  const syncDirty = async (ids) => {
    if (!embedder?.enabled || !ids?.length) return { synced: 0, failed: 0 };
    const items = ids
      .map((id) => {
        const row = store.getMemory(id);
        return row && row.content ? { id, content: row.content } : null;
      })
      .filter(Boolean);
    const res = await embedder.syncBatch(items);
    if (res.failed) log.warn({ failed: res.failed }, 'dream: some re-embeds failed — backfill will repair');
    return res;
  };
  const last = store.lastDream();
  const sinceMs = last?.finished_at ? Date.parse(last.finished_at) : 0;
  let prevScope = null;
  try {
    prevScope = JSON.parse(last?.stats_json || '{}').curatedScope ?? null;
  } catch {} // malformed stats from an old dream — rotation just restarts at guild
  const curateScope = nextCurateScope(prevScope);
  // The cursor is captured NOW and persisted as this dream's finished_at — anything
  // updated while the dream runs is picked up by the next one (no race).
  const listedAt = nowIso();
  const dreamId = store.startDream();

  try {
    // World diff: channels + emojis vs. the pinned reference memories. New emojis
    // get vision descriptions; new/deleted channels become lore for the librarian.
    let worldLines = [];
    let worldWrittenIds = [];
    if (config.discordToken) {
      try {
        const rest = new REST({ version: '10' }).setToken(config.discordToken);
        const world = await diffWorld({ config, store, llm, log, rest });
        worldLines = world.lines;
        worldWrittenIds = world.writtenIds;
      } catch (err) {
        log.warn({ err: err.message }, 'dream: world diff failed');
      }
    }

    const mems = store
      .listUpdatedSince(new Date(sinceMs).toISOString())
      .filter((m) => m.kind !== 'reference'); // reference rows are the world snapshot, maintained by the diff below
    const curateRows = store.listCurateCandidates(curateScope);
    const longRows = store.listLongMemories(LONG_MEMORY_MIN, LONG_MEMORY_LIMIT);

    // Dreamer features powered by embeddings (Phase 2): near-duplicate merge
    // candidates and tag-repair suggestions. Both are candidate lists — the
    // librarian decides.
    let dupLines = [];
    let repairLines = [];
    let allowedTagPairs = null;
    if (embedder?.enabled) {
      const pairs = embedder.dedupCandidates().slice(0, 10);
      const contentOf = new Map(store.listEmbeddable().map((r) => [r.id, r.content]));
      dupLines = pairs.map(([a, b, score]) => {
        const ca = contentOf.get(a) || '(gone)';
        const cb = contentOf.get(b) || '(gone)';
        return `[${a}] ${ca}\n  ↔ [${b}] ${cb} (similarity ${score.toFixed(2)})`;
      });
      const repairs = findUntaggedMentions(store.listEmbeddable(), store.listDirectory()).slice(0, 10);
      repairLines = repairs.map(
        (r) => `[${r.id}] mentions ${r.name} (${r.userId}) not tagged :: ${r.content}`
      );
      allowedTagPairs = new Set(repairs.map((r) => `${r.id}:${r.userId}`));
    }

    if (!mems.length && !worldLines.length && !curateRows.length && !longRows.length && !dupLines.length && !repairLines.length) {
      // Even the skip path persists the cursor so the rotation never stalls.
      store.finishDream(dreamId, { skipped: 'nothing to review', curatedScope: curateScope }, listedAt);
      log.info('dream skipped — nothing new');
      return { skipped: true };
    }

    const memLines = mems.map(
      (m) => `[${m.id}] scope=${m.scope} kind=${m.kind} strength=${m.strength.toFixed(2)} :: ${m.content}`
    );

    const res = await llm.chat({
      purpose: 'dream',
      model: config.model.dreamModel || config.model.id,
      temperature: 0.2,
      maxTokens: 3000,
      messages: [
        { role: 'system', content: DREAM_SYSTEM },
        {
          role: 'user',
          content: buildDreamPrompt({
            memories: memLines,
            worldLines,
            curateScope,
            curateLines: curateRows.map(
              (m) => `[${m.id}] scope=${m.scope} strength=${m.strength.toFixed(2)} :: ${m.content}`
            ),
            longLines: longRows.map((m) => `[${m.id}] ${m.content}`),
            dupPairs: dupLines,
            tagRepairs: repairLines,
            sinceIso: new Date(sinceMs).toISOString(),
            storeStats: store.stats(),
            caps: { guild: config.memory.maxGuild, channel: config.memory.maxChannel, user: config.memory.maxUser },
          }),
        },
      ],
    });

    const ops = parseDreamOps(res.choices?.[0]?.message?.content || '');
    const stats = applyDreamOps({
      store,
      ops,
      allowedTypes: ['merge', 'delete', 'decay', 'promote', 'compress', 'tag'],
      allowedTags: allowedTagPairs,
    });
    stats.embedded = await syncDirty([...stats.reembed, ...worldWrittenIds]);

    // Retrospective: mine the friction window for recurring corrections of the bot.
    // The window comes from the local message cache (no REST round-trips); an
    // empty cache just skips the pass — the message backfill repairs that.
    let retro = { skipped: 'message cache empty' };
    try {
      if (!config.discordToken) throw new Error('no discord token — bot lines cannot be marked');
      const window = cacheFrictionWindow({ store, sinceMs });
      const messageCount = window.reduce((n, c) => n + c.messages.length, 0);
      if (messageCount) {
        const self = await new REST({ version: '10' }).setToken(config.discordToken).get(Routes.user('@me'));
        const retroRes = await llm.chat({
          purpose: 'dream-retro',
          model: config.model.dreamModel || config.model.id,
          temperature: 0.2,
          maxTokens: 2000,
          messages: [
            { role: 'system', content: RETRO_SYSTEM },
            {
              role: 'user',
              content: buildRetroPrompt({
                windowText: renderFrictionWindow(window, {
                  selfId: self?.id ?? null,
                  selfName: self?.username ?? null,
                  map: cacheRowToTranscript,
                }),
                loreLines: store.listLoreContents(50).map(
                  (m) => `[${m.id}] ${m.scope}: ${m.content.length > 80 ? m.content.slice(0, 80) + '…' : m.content}`
                ),
                sinceIso: new Date(sinceMs).toISOString(),
              }),
            },
          ],
        });
        retro = applyDreamOps({
          store,
          ops: parseDreamOps(retroRes.choices?.[0]?.message?.content || ''),
          allowedTypes: ['write', 'delete', 'merge'],
          maxContentChars: config.memory.maxContentChars,
        });
        retro.embedded = await syncDirty(retro);
        retro.windowMessages = messageCount;
      } else {
        retro = { skipped: 'no messages since last dream' };
      }
    } catch (err) {
      log.warn({ err: err.message }, 'dream: retrospective failed');
      retro = { skipped: `error: ${err.message}` };
    }

    const result = { ...stats, curatedScope: curateScope, retro };
    store.finishDream(dreamId, { memoriesReviewed: memLines.length, worldChanges: worldLines.length, ...result }, listedAt);
    log.info(
      { ...stats, memoriesReviewed: memLines.length, worldChanges: worldLines.length, curateScope, retro },
      'dream complete'
    );
    return result;
  } catch (err) {
    store.finishDream(dreamId, { error: err.message, curatedScope: curateScope }, listedAt);
    throw err;
  }
}

export function buildDreamPrompt({
  memories,
  worldLines,
  curateScope,
  curateLines,
  longLines,
  dupPairs = [],
  tagRepairs = [],
  sinceIso,
  storeStats = {},
  caps = {},
}) {
  const scopes = ['guild', 'channel', 'user'];
  const counts = scopes.map((s) => `${s}: ${storeStats[s] || 0}/${caps[s] ?? '?'}`).join(', ');
  const over = scopes.filter((s) => caps[s] != null && (storeStats[s] || 0) > caps[s]);
  const prune = over.length
    ? `\nThe store is over cap (${over.join(', ')}). Deleting down to cap is part of this pass — issue delete/merge ops for at least ${over.reduce(
        (sum, s) => sum + ((storeStats[s] || 0) - caps[s]),
        0
      )} of the least valuable entries in those scopes: one-off recaps, stale trivia, superseded duplicates, lowest strength first. Pinned and reference rows are exempt.`
    : '';
  const curate =
    curateLines?.length
      ? `\n\n== CURATE (scope: ${curateScope}) ==\nRows that rarely change, weakest first — quality pass (see rules):\n${curateLines.join('\n')}`
      : '';
  const long = longLines?.length
    ? `\n\n== LONG MEMORIES ==\nOver 250 characters — compress what is bloated:\n${longLines.join('\n')}`
    : '';
  const dup = dupPairs?.length
    ? `\n\n== DUPLICATE PAIRS ==\nNear-identical (cosine similarity) — merge real duplicates, skip same-topic pairs:\n${dupPairs.join('\n')}`
    : '';
  const tags = tagRepairs?.length
    ? `\n\n== TAG REPAIR ==\nText names a person not in the tags — tag ops for genuine ownership:\n${tagRepairs.join('\n')}`
    : '';
  return `Time now: ${new Date().toISOString()}. Last dream: ${sinceIso}.
Below: the memory entries that changed since the last dream, then world changes the bot noticed (new/deleted channels, new emojis).

== CHANGED MEMORIES ==
${memories || '(none)'}

== WORLD CHANGES ==
${worldLines?.length ? worldLines.join('\n') : '(none — server layout is unchanged)'}${curate}${long}${dup}${tags}

== STORE ==
${counts}${prune}

Produce the ops JSON now.`;
}

export function buildRetroPrompt({ windowText, loreLines, sinceIso }) {
  return `Time now: ${new Date().toISOString()}. Last dream: ${sinceIso}.

== FRICTION WINDOW (channel messages since the last dream, oldest first) ==
${windowText}

== EXISTING LORE ==
${loreLines?.length ? loreLines.join('\n') : '(the store is empty)'}

Produce the ops JSON now ({"ops":[]} is a valid answer).`;
}

// --- Friction window: REST fetch + pure rendering -----------------------------

// Map a raw REST channel-message JSON into the shape formatTranscript expects.
export function restMessageToTranscript(m) {
  const author = m.author || {};
  return {
    id: m.id,
    author: {
      id: author.id,
      username: author.username,
      globalName: author.global_name || author.username,
      bot: !!author.bot,
    },
    member: { displayName: m.member?.nick || author.global_name || author.username },
    content: m.content || '',
    createdTimestamp: m.timestamp ? Date.parse(m.timestamp) : 0,
    reference: m.referenced_message ? { messageId: m.referenced_message.id } : null,
    attachments: new Map((m.attachments || []).map((a) => [a.id, { ...a, name: a.filename }])),
    embeds: m.embeds || [],
    mentions: {
      users: new Map(
        (m.mentions || []).map((u) => [u.id, { id: u.id, globalName: u.global_name || u.username, username: u.username }])
      ),
      members: new Map(),
    },
  };
}

// Pure: rendered friction window from per-channel message arrays. `map` turns
// each message into transcript shape (REST JSON by default; the cache path maps
// its own rows).
export function renderFrictionWindow(channels, { selfId = null, selfName = null, map = restMessageToTranscript } = {}) {
  const parts = [];
  let total = 0;
  let count = 0;
  // Seed the self entry so <@botId> in someone's message renders as @Name.
  const mentionNames = new Map(selfId ? [[selfId, selfName || 'you']] : []);
  for (const { name, messages } of channels) {
    if (!messages?.length || count >= FRICTION_MAX_MESSAGES) break;
    const text = formatTranscript(
      messages.map(map).filter((m) => m.createdTimestamp > 0),
      { maxChars: FRICTION_MSG_CHARS, selfId, mentionNames }
    );
    if (total + text.length > FRICTION_WINDOW_CHARS && parts.length) break;
    parts.push(`# ${name}\n${text}`);
    total += text.length;
    count += messages.length;
  }
  return parts.join('\n\n');
}

// Friction window from the local message cache (kept current by the listeners,
// backfilled at deploy time) — no REST round-trips. Takes the NEWEST
// FRICTION_MAX_MESSAGES and groups them by channel, chronologically within each.
export function cacheFrictionWindow({ store, sinceMs }) {
  // NEWEST first from the store: the cap keeps the freshest traffic, and grouping
  // in this order puts the most recently active channel first. Then each channel's
  // messages are reversed into chronological order for the transcript.
  const rows = store.messagesSince(new Date(sinceMs).toISOString(), FRICTION_MAX_MESSAGES);
  const byChannel = new Map();
  for (const r of rows) {
    const key = `${r.channel_id}`;
    if (!byChannel.has(key)) byChannel.set(key, { name: r.channel_name || r.channel_id, messages: [] });
    byChannel.get(key).messages.push(r);
  }
  for (const c of byChannel.values()) c.messages.reverse();
  return [...byChannel.values()];
}

// Map a cached message row into transcript shape.
export function cacheRowToTranscript(row) {
  return {
    id: row.id,
    author: { id: row.author_id, username: row.author_name || row.author_id, globalName: row.author_name },
    member: { displayName: row.author_name || row.author_id },
    content: row.content || '',
    createdTimestamp: row.created_at ? Date.parse(row.created_at) : 0,
    reference: null,
    attachments: new Map(),
    embeds: [],
    mentions: { users: new Map(), members: new Map() },
  };
}

// qwen3-style models may emit hidden reasoning before the JSON — strip it.
export function parseDreamOps(text) {
  const cleaned = String(text || '')
    .replace(/<think[\s\S]*?<\/think>/gi, '')
    .replace(/<think[\s\S]*$/i, '');
  const match = cleaned.match(/\{[\s\S]*\}/);
  if (!match) return [];
  try {
    const parsed = JSON.parse(match[0]);
    return Array.isArray(parsed.ops) ? parsed.ops : [];
  } catch {
    return [];
  }
}

// Apply ops in one transaction. `allowedTypes` keeps each model call's op menu
// honest (librarian and retro have disjoint menus); ops outside it count invalid.
// `maxContentChars` (when set) refuses over-length retro writes — never truncates.
// `allowedTags` (Set of "id:userId") bounds tag ops to host-suggested pairs — the
// model cannot invent ownership. Returns stats plus `reembed`: the ids whose
// content changed (need re-embedding). promote/decay keep the content, so their
// vectors stay valid.
export function applyDreamOps({ store, ops, allowedTypes = null, maxContentChars = 0, allowedTags = null }) {
  const stats = { write: 0, merge: 0, delete: 0, promote: 0, decay: 0, compress: 0, tag: 0, invalid: 0 };
  const reembed = [];
  const allowed = allowedTypes ? new Set(allowedTypes) : null;
  const idsOf = (op) => {
    const raw = Array.isArray(op.ids) ? op.ids : op.id != null ? [op.id] : [];
    return raw.map(Number).filter((n) => Number.isSafeInteger(n) && n > 0);
  };

  store.transaction(() => {
    for (const op of Array.isArray(ops) ? ops : []) {
      if (allowed && !allowed.has(op?.type)) {
        stats.invalid++;
        continue;
      }
      try {
        switch (op?.type) {
          case 'merge': {
            const ids = idsOf(op);
            if (ids.length > 1 && typeof op.content === 'string' && op.content.trim()) {
              store.updateMemory(ids[0], { content: op.content });
              store.mergeMemoryUsers(ids[0], ids.slice(1));
              for (const id of ids.slice(1)) store.deleteMemory(id);
              reembed.push(ids[0]);
              stats.merge++;
            } else stats.invalid++;
            break;
          }
          case 'delete': {
            let n = 0;
            for (const id of idsOf(op)) if (store.deleteMemory(id)) n++;
            stats.delete += n;
            break;
          }
          case 'promote':
            for (const id of idsOf(op)) store.promoteMemory(id);
            stats.promote++;
            break;
          case 'decay': {
            let n = 0;
            for (const id of idsOf(op)) if (store.decayMemory(id)) n++;
            stats.decay += n;
            break;
          }
          case 'compress': {
            const ids = idsOf(op);
            if (ids.length === 1 && typeof op.content === 'string' && op.content.trim()) {
              store.updateMemory(ids[0], { content: op.content });
              reembed.push(ids[0]);
              stats.compress++;
            } else stats.invalid++;
            break;
          }
          case 'tag': {
            const ids = idsOf(op);
            const wanted = (Array.isArray(op.user_ids) ? op.user_ids : []).map(String);
            if (!ids.length || !wanted.length) {
              stats.invalid++;
              break;
            }
            let applied = 0;
            for (const id of ids) {
              for (const uid of wanted) {
                // Suggestion-list guard: only host-suggested (id, user) pairs land,
                // and only while the content still names the person.
                if (allowedTags && !allowedTags.has(`${id}:${uid}`)) {
                  stats.invalid++;
                  continue;
                }
                const row = store.getMemory(id);
                const u = store.getUser(uid);
                if (!row || !u?.display_name || !mentionsName(row.content, u.display_name)) {
                  stats.invalid++;
                  continue;
                }
                applied += store.addMemoryUsers(id, [uid]);
              }
            }
            stats.tag += applied;
            break;
          }
          case 'write': {
            const content = typeof op.content === 'string' ? op.content.trim() : '';
            if (maxContentChars && content.length > maxContentChars) {
              stats.invalid++;
              break;
            }
            const id = store.writeMemory({
              scope: op.scope,
              user_id: op.scope === 'user' ? (op.user_ids || [])[0] || null : null,
              content,
              source: 'dream',
              user_ids: op.user_ids,
            });
            reembed.push(id);
            stats.write++;
            break;
          }
          default:
            stats.invalid++;
        }
      } catch {
        stats.invalid++;
      }
    }
  })();
  return { ...stats, reembed };
}
