// Reference memories + world diffing for the dreamer.
//
// The seed writes two pinned 'reference' memories: the channel list and the emoji
// list. Each dream pass fetches current reality via REST and diffs it against
// those rows — new/deleted channels become memories (dead channels' memories
// decay), new emojis get a vision description written as their own memory, and
// the reference rows are rewritten to match reality.
import { Routes } from 'discord.js';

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
  // one item per line — the world-diff parses these lines back as individual items
  return chunks.map((items2, i) => ({ content: `${marker} part ${i + 1}/${chunks.length}\n${items2.join('\n')}` }));
}

export function writeReference(store, marker, items) {
  for (const row of store.referenceRows(marker)) store.deleteMemory(row.id);
  let written = 0;
  for (const { content } of chunkRef(marker, items)) {
    store.writeMemory({ scope: 'guild', content, kind: 'reference', source: 'dream', pinned: true });
    written++;
  }
  return written;
}

function refRows(store, marker) {
  return store.referenceRows(marker);
}

export async function diffWorld({ config, store, llm, log, rest }) {
  const lines = [];
  // Memory ids written outside applyDreamOps (emoji observations) — runDream embeds
  // these so dream-written rows never stay keyword-only until the next backfill.
  const writtenIds = [];
  const guildId = config.guildId;

  // --- member directory sync: keeps tag names current through renames/joins/leaves.
  // Purely mechanical (SQL sweep) — the librarian model never sees member lists. ---
  try {
    const members = [];
    let after = null;
    for (;;) {
      const qs = new URLSearchParams({ limit: '1000' });
      if (after) qs.set('after', after);
      const page = await rest.get(`${Routes.guildMembers(guildId)}?${qs}`);
      members.push(...page);
      if (page.length < 1000) break;
      after = page[page.length - 1].user.id;
    }
    const synced = store.syncMemberTags(
      members.map((m) => ({
        id: m.user.id,
        username: m.user.username,
        display_name: m.nick || m.user.global_name || m.user.username,
        bot: m.user.bot,
      }))
    );
    log.info({ synced }, 'dream: member directory + tag names synced');
  } catch (err) {
    log.warn({ err: err.message }, 'dream: member sync failed');
  }

  // --- channels ---
  try {
    const channels = (await rest.get(Routes.guildChannels(guildId))).filter((c) => c.type === 0);
    const current = channels
      .sort((a, b) => (a.position ?? 0) - (b.position ?? 0))
      .map((c) => `#${c.name} (${c.id})`);
    const stored = refRows(store, '[ref:channels]').flatMap((r) => r.content.match(/#[^\s(]+\s*\(\d+\)/g) || []);
    const storedSet = new Set(stored.map((s) => s.trim()));
    const currentSet = new Set(current);
    const created = current.filter((c) => !storedSet.has(c));
    const deleted = stored.filter((c) => c && !currentSet.has(c));

    if (created.length || deleted.length) {
      writeReference(store, '[ref:channels]', current);
      if (created.length) lines.push(`New channels appeared: ${created.join(', ')}`);
      if (deleted.length) {
        lines.push(`Channels deleted: ${deleted.join(', ')}`);
        const deadIds = deleted.flatMap((d) => [...d.matchAll(/\((\d+)\)/g)].map((m) => m[1]));
        for (const id of deadIds) {
          for (const m of store.channelTop(id, 50)) {
            if (!m.pinned) store.decayMemory(m.id);
          }
        }
      }
    }
  } catch (err) {
    log.warn({ err: err.message }, 'dream: channel diff failed');
  }

  // --- emojis (new ones get a vision description) ---
  try {
    const emojis = await rest.get(Routes.guildEmojis(guildId));
    const emojiNames = emojis.map((e) => `:${e.name}:`).sort();
    const stored = new Set(
      refRows(store, '[ref:emojis]').flatMap((r) => r.content.split('\n').slice(1).join(' ').match(/:[^:\s]+:/g) || [])
    );    const fresh = emojis.filter((e) => !stored.has(`:${e.name}:`));

    for (const e of fresh) {
      const url = `https://cdn.discordapp.com/emojis/${e.id}.${e.animated ? 'gif' : 'png'}`;
      try {
        const res = await llm.chat({
          purpose: 'vision',
          model: config.model.visionModel || config.model.id,
          temperature: 0.3,
          maxTokens: 300,
          messages: [
            {
              role: 'user',
              content: [
                { type: 'text', text: 'Describe this Discord emoji in one short line: what or who is depicted.' },
                { type: 'image_url', image_url: { url } },
              ],
            },
          ],
        });
        const desc = (res.choices?.[0]?.message?.content || '').trim().replace(/\s+/g, ' ').slice(0, 150);
        const id = store.writeMemory({
          scope: 'guild',
          content: `Emoji :${e.name}: — ${desc}`,
          kind: 'observation',
          source: 'dream',
        });
        writtenIds.push(id);
        lines.push(`New emoji seen and described: :${e.name}:`);
      } catch (err) {
        log.warn({ emoji: e.name, err: err.message }, 'dream: emoji vision failed');
        lines.push(`New emoji (vision failed): :${e.name}:`);
      }
    }

    if (fresh.length || emojiNames.length !== stored.size) {
      writeReference(store, '[ref:emojis]', emojiNames);
    }
  } catch (err) {
    log.warn({ err: err.message }, 'dream: emoji diff failed');
  }

  return { lines, writtenIds };
}
