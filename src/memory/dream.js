// Dreaming: periodic consolidation of the memory STORE — the dream never reads
// channel messages, but it DOES diff world state (channels, emojis) against its
// reference memories: new/deleted channels become lore, new emojis get vision
// descriptions. The librarian reviews memories changed since the last dream and
// emits structural ops (merge/delete/decay/promote) applied in one transaction.
// New facts enter the store mainly via the model's memory_write tool during chats.
// The parser and op applier are exported pure for testing.
import { REST } from 'discord.js';
import { diffWorld } from './reference.js';

const DREAM_SYSTEM = `You are the memory subsystem of a Discord bot. You will be given the memory entries that changed since the last dream (with ids). Your job: keep the memory store small, accurate and useful. The store is for DURABLE lore — ongoing traits, grudges, bits, relationships, server facts. It is not a chat diary.

Respond with ONLY a JSON object of this shape:
{"ops":[{"type":"..."}]}

Allowed ops:
- {"type":"merge","ids":[1,2],"content":"..."} — several memories say the same thing; replace them with one better memory (the first id survives).
- {"type":"delete","ids":[3]} — wrong, outdated, trivia, or ONE-OFF CONVERSATION RECAPS: day digests and single-moment chatter with no lasting relevance get deleted. When in doubt between keeping and deleting a one-off, delete it.
- {"type":"decay","ids":[4]} — still true but not important right now; it will fade over time.
- {"type":"promote","ids":[5]} — a recurring, important fact about a person or the server; moves to long-term guild memory.

Rules:
- Never invent facts that are not supported by the memories given.
- Prefer fewer, well-written memories over many small ones.
- Write memories as short third-person notes: "likes cheap instant ramen", "organizes the monthly game night".
- Do not rewrite memories that are already fine — but be ruthless about one-off recaps.
- The STORE section shows current usage vs per-scope caps. When a scope is over cap, deleting down to cap is part of the job: pick the least valuable entries in that scope.`;

export async function runDream({ config, log, llm, store }) {
  const last = store.lastDream();
  const sinceMs = last?.finished_at ? Date.parse(last.finished_at) : 0;
  // The cursor is captured NOW and persisted as this dream's finished_at — anything
  // updated while the dream runs is picked up by the next one (no race).
  const listedAt = nowIso();
  const dreamId = store.startDream();

  try {
    // World diff: channels + emojis vs. the pinned reference memories. New emojis
    // get vision descriptions; new/deleted channels become lore for the librarian.
    let worldLines = [];
    if (config.discordToken) {
      try {
        const rest = new REST({ version: '10' }).setToken(config.discordToken);
        worldLines = await diffWorld({ config, store, llm, log, rest });
      } catch (err) {
        log.warn({ err: err.message }, 'dream: world diff failed');
      }
    }

    const mems = store
      .listUpdatedSince(new Date(sinceMs).toISOString())
      .filter((m) => m.kind !== 'reference'); // reference rows are the world snapshot, maintained by the diff below
    if (!mems.length && !worldLines.length) {
      store.finishDream(dreamId, { skipped: 'no memories changed and no world diffs' }, listedAt);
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
            sinceIso: new Date(sinceMs).toISOString(),
            storeStats: store.stats(),
            caps: { guild: config.memory.maxGuild, channel: config.memory.maxChannel, user: config.memory.maxUser },
          }),
        },
      ],
    });

    const ops = parseDreamOps(res.choices?.[0]?.message?.content || '');
    const stats = applyDreamOps({ store, ops });
    store.finishDream(dreamId, { memoriesReviewed: memLines.length, worldChanges: worldLines.length, ops: stats }, listedAt);
    log.info({ ...stats, memoriesReviewed: memLines.length, worldChanges: worldLines.length }, 'dream complete');
    return stats;
  } catch (err) {
    store.finishDream(dreamId, { error: err.message }, listedAt);
    throw err;
  }
}

export function buildDreamPrompt({ memories, worldLines, sinceIso, storeStats = {}, caps = {} }) {
  const scopes = ['guild', 'channel', 'user'];
  const counts = scopes.map((s) => `${s}: ${storeStats[s] || 0}/${caps[s] ?? '?'}`).join(', ');
  const over = scopes.filter((s) => caps[s] != null && (storeStats[s] || 0) > caps[s]);
  const prune = over.length
    ? `\nThe store is over cap (${over.join(', ')}). Deleting down to cap is part of this pass — issue delete/merge ops for at least ${over.reduce(
        (sum, s) => sum + ((storeStats[s] || 0) - caps[s]),
        0
      )} of the least valuable entries in those scopes: one-off recaps, stale trivia, superseded duplicates, lowest strength first. Pinned and reference rows are exempt.`
    : '';
  return `Time now: ${new Date().toISOString()}. Last dream: ${sinceIso}.
Below: the memory entries that changed since the last dream, then world changes the bot noticed (new/deleted channels, new emojis).

== CHANGED MEMORIES ==
${memories || '(none)'}

== WORLD CHANGES ==
${worldLines?.length ? worldLines.join('\n') : '(none — server layout is unchanged)'}

== STORE ==
${counts}${prune}

Produce the ops JSON now.`;
}

// qwen3-style models may emit <think>…</think> reasoning before the JSON — strip it.
const nowIso = () => new Date().toISOString();

export function parseDreamOps(text) {
  const cleaned = String(text || '')
    .replace(/<think>[\s\S]*?<\/think>/gi, '')
    .replace(/<think>[\s\S]*$/i, '');
  const match = cleaned.match(/\{[\s\S]*\}/);
  if (!match) return [];
  try {
    const parsed = JSON.parse(match[0]);
    return Array.isArray(parsed.ops) ? parsed.ops : [];
  } catch {
    return [];
  }
}

export function applyDreamOps({ store, ops }) {
  const stats = { merge: 0, delete: 0, promote: 0, decay: 0, invalid: 0 };
  const idsOf = (op) => {
    const raw = Array.isArray(op.ids) ? op.ids : op.id != null ? [op.id] : [];
    return raw.map(Number).filter((n) => Number.isSafeInteger(n) && n > 0);
  };

  store.transaction(() => {
    for (const op of Array.isArray(ops) ? ops : []) {
      try {
        switch (op?.type) {
          case 'merge': {
            const ids = idsOf(op);
            if (ids.length > 1 && typeof op.content === 'string' && op.content.trim()) {
              store.updateMemory(ids[0], { content: op.content });
              store.mergeMemoryUsers(ids[0], ids.slice(1));
              for (const id of ids.slice(1)) store.deleteMemory(id);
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
          default:
            stats.invalid++;
        }
      } catch {
        stats.invalid++;
      }
    }
  })();
  return stats;
}
