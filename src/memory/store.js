// All SQLite access lives here — prepared statements over the tables from db.js.
// Convention: timestamps are ISO UTC strings from nowIso(); memory scope rules are
// enforced here (user scope needs user_id, channel scope needs channel_id).
import { cosineSimilarity, blobToVec } from './embed.js';

const nowIso = () => new Date().toISOString();

function escapeLike(text) {
  return text.replace(/[\\%_]/g, (ch) => `\\${ch}`);
}

export function makeStore(db) {
  const stmt = {
    insertMemory: db.prepare(`
      INSERT INTO memories (scope, user_id, channel_id, kind, content, source, pinned, created_at, updated_at, last_hit_at)
      VALUES (@scope, @user_id, @channel_id, @kind, @content, @source, @pinned, @now, @now, @now)
    `),
    getMemory: db.prepare('SELECT * FROM memories WHERE id = ?'),
    guildTop: db.prepare(`
      SELECT * FROM memories WHERE scope = 'guild'
      ORDER BY pinned DESC, strength DESC, updated_at DESC LIMIT ?
    `),
    channelTop: db.prepare(`
      SELECT * FROM memories WHERE scope = 'channel' AND channel_id = ?
      ORDER BY pinned DESC, strength DESC, updated_at DESC LIMIT ?
    `),
    userTop: db.prepare(`
      SELECT * FROM memories WHERE scope = 'user' AND user_id = ?
      ORDER BY pinned DESC, strength DESC, updated_at DESC LIMIT ?
    `),
    insertTag: db.prepare(`
      INSERT INTO memory_users (memory_id, user_id, username, nickname)
      VALUES (?, ?, ?, ?)
      ON CONFLICT(memory_id, user_id) DO UPDATE SET
        username = COALESCE(excluded.username, username),
        nickname = COALESCE(excluded.nickname, nickname)
    `),
    clearTags: db.prepare('DELETE FROM memory_users WHERE memory_id = ?'),
    renameTagSweep: db.prepare('UPDATE memory_users SET username = @username, nickname = @nickname WHERE user_id = @id'),
    linkAlias: db.prepare('INSERT OR IGNORE INTO user_aliases (user_id, alias_id) VALUES (?, ?)'),
    aliasesOf: db.prepare('SELECT alias_id FROM user_aliases WHERE user_id = ?'),
    mainIdsOf: db.prepare('SELECT user_id FROM user_aliases WHERE alias_id = ?'),
    updateTouchHits: db.prepare('UPDATE memories SET last_hit_at = @now WHERE id = @id'),
    upsertUser: db.prepare(`
      INSERT INTO users (user_id, username, display_name, avatar_url, first_seen, last_seen)
      VALUES (@user_id, @username, @display_name, @avatar_url, @now, @now)
      ON CONFLICT(user_id) DO UPDATE SET
        username = COALESCE(excluded.username, users.username),
        display_name = COALESCE(excluded.display_name, users.display_name),
        avatar_url = COALESCE(excluded.avatar_url, users.avatar_url),
        last_seen = @now
    `),
    touchHuman: db.prepare(`
      INSERT INTO channel_state (channel_id, last_human_message_at) VALUES (@id, @now)
      ON CONFLICT(channel_id) DO UPDATE SET last_human_message_at = excluded.last_human_message_at
    `),
    touchBot: db.prepare(`
      INSERT INTO channel_state (channel_id, last_bot_message_at) VALUES (@id, @now)
      ON CONFLICT(channel_id) DO UPDATE SET last_bot_message_at = excluded.last_bot_message_at
    `),
    getUser: db.prepare('SELECT * FROM users WHERE user_id = ?'),
    getChannelState: db.prepare('SELECT * FROM channel_state WHERE channel_id = ?'),
    recordLlmCall: db.prepare(`
      INSERT INTO llm_calls (at, purpose, trigger, model, prompt_tokens, completion_tokens, total_tokens, cost, duration_ms)
      VALUES (@at, @purpose, @trigger, @model, @prompt_tokens, @completion_tokens, @total_tokens, @cost, @duration_ms)
    `),
    startDream: db.prepare('INSERT INTO dream_log (started_at) VALUES (@now)'),
    finishDream: db.prepare('UPDATE dream_log SET finished_at = @now, stats_json = @stats WHERE id = @id'),
    lastDream: db.prepare('SELECT * FROM dream_log WHERE finished_at IS NOT NULL ORDER BY id DESC LIMIT 1'),
    listUpdatedSince: db.prepare(
      'SELECT * FROM memories WHERE updated_at > ? ORDER BY updated_at DESC LIMIT 200'
    ),
    // Dream curate rotation: weakest rows of ONE scope, regardless of recent edits —
    // rows that never change still deserve a quality pass.
    listCurateCandidates: db.prepare(`
      SELECT * FROM memories
      WHERE scope = ? AND kind != 'reference' AND pinned = 0
      ORDER BY strength ASC, updated_at ASC LIMIT ?
    `),
    // Over-long rows offered for the compress op (reference rows are deliberately long).
    listLongMemories: db.prepare(`
      SELECT * FROM memories
      WHERE kind != 'reference' AND pinned = 0 AND length(content) > ?
      ORDER BY length(content) DESC LIMIT ?
    `),
    listLoreContents: db.prepare(`
      SELECT id, scope, content FROM memories
      WHERE kind != 'reference' AND pinned = 0
      ORDER BY strength DESC, updated_at DESC LIMIT ?
    `),
    memoryStats: db.prepare('SELECT scope, COUNT(*) AS n FROM memories GROUP BY scope'),
    // Embeddings (memory_vecs): one vector per memory, same model+dims space only.
    upsertVec: db.prepare(
      'INSERT OR REPLACE INTO memory_vecs (memory_id, model, dims, vec, updated_at) VALUES (?, ?, ?, ?, ?)'
    ),
    getVec: db.prepare('SELECT * FROM memory_vecs WHERE memory_id = ?'),
    vecsInSpace: db.prepare('SELECT memory_id, vec FROM memory_vecs WHERE model = ? AND dims = ?'),
    deleteVec: db.prepare('DELETE FROM memory_vecs WHERE memory_id = ?'),
    deleteVecsByChannel: db.prepare(`
      DELETE FROM memory_vecs WHERE memory_id IN (
        SELECT id FROM memories WHERE scope = 'channel' AND channel_id = ?
      )
    `),
    countVecs: db.prepare('SELECT COUNT(*) AS n FROM memory_vecs'),
    // Embeddable pool for the dreamer's dedup + the backfill script.
    listEmbeddable: db.prepare("SELECT * FROM memories WHERE kind != 'reference'"),
    listDirectory: db.prepare('SELECT user_id, username, display_name FROM users WHERE display_name IS NOT NULL'),
    // --- Message cache (messages + message_fts): the search corpus. ---
    putMessage: db.prepare(`
      INSERT OR IGNORE INTO messages (id, channel_id, channel_name, author_id, author_name, content, created_at, edited_at)
      VALUES (@id, @channel_id, @channel_name, @author_id, @author_name, @content, @created_at, @edited_at)
    `),
    putFts: db.prepare('INSERT INTO message_fts (content, message_id) VALUES (?, ?)'),
    ftsRow: db.prepare('SELECT rowid FROM message_fts WHERE message_id = ?'),
    deleteFts: db.prepare('DELETE FROM message_fts WHERE message_id = ?'),
    updateMessageRow: db.prepare('UPDATE messages SET content = @content, edited_at = @edited_at WHERE id = @id'),
    deleteMessage: db.prepare('DELETE FROM messages WHERE id = ?'),
    countMessages: db.prepare('SELECT COUNT(*) AS n FROM messages'),
    countSinceLastBot: db.prepare(`
      SELECT COUNT(*) AS n,
             (SELECT MAX(created_at) FROM messages WHERE channel_id = @ch AND author_id = @self) AS lastBotAt
        FROM messages
       WHERE channel_id = @ch
         AND author_id != @self
         AND created_at > COALESCE((SELECT MAX(created_at) FROM messages WHERE channel_id = @ch AND author_id = @self), '')`),
    messagesSince: db.prepare(
      'SELECT id, channel_id, channel_name, author_id, author_name, content, created_at FROM messages WHERE created_at > ? ORDER BY created_at DESC LIMIT ?'
    ),
    messageContent: db.prepare('SELECT content FROM messages WHERE id = ?'),
    ftsCount: db.prepare(`
      SELECT COUNT(*) AS n FROM message_fts f JOIN messages m ON m.id = f.message_id
      WHERE message_fts MATCH @match
        AND (@channel_id IS NULL OR m.channel_id = @channel_id)
        AND (@author_id IS NULL OR m.author_id = @author_id)
        AND (@after IS NULL OR m.created_at >= @after)
        AND (@before IS NULL OR m.created_at <= @before)
    `),
    ftsSearch: db.prepare(`
      SELECT m.* FROM message_fts f JOIN messages m ON m.id = f.message_id
      WHERE message_fts MATCH @match
        AND (@channel_id IS NULL OR m.channel_id = @channel_id)
        AND (@author_id IS NULL OR m.author_id = @author_id)
        AND (@after IS NULL OR m.created_at >= @after)
        AND (@before IS NULL OR m.created_at <= @before)
      ORDER BY m.created_at DESC LIMIT @limit OFFSET @offset
    `),
  };

  function writeMemory({ scope, user_id = null, channel_id = null, kind = 'fact', content, source = 'model', pinned = 0, user_ids = [] }) {
    if (!['guild', 'user', 'channel'].includes(scope)) throw new Error(`invalid scope: ${scope}`);
    if (scope === 'user' && !user_id) throw new Error('user-scoped memories need user_id');
    if (scope === 'channel' && !channel_id) throw new Error('channel-scoped memories need channel_id');
    if (scope === 'guild') {
      user_id = null;
      channel_id = null;
    }
    content = String(content || '').trim();
    if (!content) throw new Error('memory content is empty');
    if (content.length > 2000) content = content.slice(0, 2000);
    // Multi-user tags: tagged memories only surface when one of these users is present.
    // Each tag row carries id + username + nickname from the member directory.
    const tags = [...new Set((Array.isArray(user_ids) ? user_ids : []).map(String).filter((u) => /^\d{15,21}$/.test(u)))];
    return db.transaction(() => {
      const info = stmt.insertMemory.run({
        scope,
        user_id,
        channel_id,
        kind,
        content,
        source,
        pinned: pinned ? 1 : 0,
        now: nowIso(),
      });
      const mid = Number(info.lastInsertRowid);
      for (const uid of tags) {
        const u = stmt.getUser.get(uid);
        stmt.insertTag.run(mid, uid, u?.username ?? null, u?.display_name ?? null);
      }
      return mid;
    })();
  }

  // Attaches `users` (ids) and `user_tags` ({id, username, nickname}) to each row.
  function attachTags(rows) {
    if (!rows.length) return rows;
    const ids = rows.map((r) => r.id);
    const ph = ids.map(() => '?').join(',');
    const pairs = db
      .prepare(`SELECT memory_id, user_id, username, nickname FROM memory_users WHERE memory_id IN (${ph})`)
      .all(...ids);
    const byMemory = new Map();
    for (const p of pairs) {
      if (!byMemory.has(p.memory_id)) byMemory.set(p.memory_id, []);
      byMemory.get(p.memory_id).push(p);
    }
    for (const r of rows) {
      const tags = byMemory.get(r.id) || [];
      r.users = tags.map((t) => t.user_id);
      r.user_tags = tags.map((t) => ({ id: t.user_id, username: t.username, nickname: t.nickname }));
    }
    return rows;
  }

  const getMemory = (id) => {
    const row = stmt.getMemory.get(id);
    return row ? attachTags([row])[0] : row;
  };

  // Links a main id with alt ids (stored symmetrically) and applies the mass retag
  // retroactively: every memory tagged the main id gains the aliases, and every
  // memory tagged an alias gains the main id — memories follow the person.
  // Tag names are refreshed from the directory for both ids afterwards.
  function linkUsers(user_id, alias_ids = []) {
    const main = String(user_id);
    if (!/^\d{15,21}$/.test(main)) throw new Error('user_id must be a Discord user id');
    const aliases = [
      ...new Set(
        (Array.isArray(alias_ids) ? alias_ids : [])
          .map(String)
          .filter((a) => /^\d{15,21}$/.test(a) && a !== main)
      ),
    ];
    if (!aliases.length) return { linked: 0 };
    db.transaction(() => {
      for (const alias of aliases) {
        stmt.linkAlias.run(main, alias);
        stmt.linkAlias.run(alias, main);
        db.prepare(
          'INSERT OR IGNORE INTO memory_users (memory_id, user_id, username, nickname) SELECT memory_id, ?, username, nickname FROM memory_users WHERE user_id = ?'
        ).run(alias, main);
        db.prepare(
          'INSERT OR IGNORE INTO memory_users (memory_id, user_id, username, nickname) SELECT memory_id, ?, username, nickname FROM memory_users WHERE user_id = ?'
        ).run(main, alias);
        // refresh the copied tag names from the directory
        for (const uid of [main, alias]) {
          const u = stmt.getUser.get(uid);
          if (u) stmt.renameTagSweep.run({ id: uid, username: u.username, nickname: u.display_name });
        }
      }
    })();
    return { linked: aliases.length };
  }

  // Expands ids with their linked alts so presence checks match the person.
  function expandUserIds(ids) {
    const out = new Set((ids || []).map(String));
    for (const id of out) {
      for (const r of stmt.aliasesOf.all(id)) out.add(r.alias_id);
      for (const r of stmt.mainIdsOf.all(id)) out.add(r.user_id);
    }
    return [...out];
  }

  // Replaces the tag set of one memory, filling names from the member directory.
  function setMemoryUsers(id, userIds = []) {
    const tags = [...new Set((Array.isArray(userIds) ? userIds : []).map(String).filter((u) => /^\d{15,21}$/.test(u)))];
    db.transaction(() => {
      stmt.clearTags.run(id);
      for (const uid of tags) {
        const u = stmt.getUser.get(uid);
        stmt.insertTag.run(id, uid, u?.username ?? null, u?.display_name ?? null);
      }
    })();
    return getMemory(id);
  }

  // Mechanical rename sweep: refresh username/nickname on every tag row of the
  // given members (and upsert the directory). Called by the dream's member sync.
  function syncMemberTags(members) {
    let synced = 0;
    db.transaction(() => {
      for (const m of members) {
        if (m.bot) continue;
        stmt.upsertUser.run({
          user_id: m.id,
          username: m.username,
          display_name: m.display_name,
          avatar_url: null,
          now: nowIso(),
        });
        stmt.renameTagSweep.run({ id: m.id, username: m.username, nickname: m.display_name });
        synced++;
      }
    })();
    return synced;
  }

  // /flush-channel: delete all channel-scoped memories for a channel, reset its
  // state, and stamp the flush moment — the transcript builder ignores everything
  // older, so the bot's context window effectively starts at the flush point.
  function clearChannelData(channelId) {
    const memories = db.transaction(() => {
      stmt.deleteVecsByChannel.run(channelId);
      return db
        .prepare("DELETE FROM memories WHERE scope = 'channel' AND channel_id = ?")
        .run(channelId).changes;
    })();
    db.prepare(`
      INSERT INTO channel_state (channel_id, context_cleared_at) VALUES (?, ?)
      ON CONFLICT(channel_id) DO UPDATE SET
        context_cleared_at = excluded.context_cleared_at,
        last_bot_message_at = NULL,
        last_human_message_at = NULL
    `).run(channelId, nowIso());
    return { memories };
  }

  // Dream merge: union the tags of absorbed memories into the survivor BEFORE
  // the sources are deleted (the FK cascade would otherwise wipe them).
  function mergeMemoryUsers(targetId, sourceIds) {
    const src = (sourceIds || []).map(Number).filter(Number.isSafeInteger);
    if (!src.length) return;
    const ph = src.map(() => '?').join(',');
    const rows = db
      .prepare(`SELECT DISTINCT user_id, username, nickname FROM memory_users WHERE memory_id IN (${ph})`)
      .all(...src);
    for (const r of rows) stmt.insertTag.run(targetId, r.user_id, r.username, r.nickname);
  }

  function searchMemories({ query, scope, user_id, channel_id, limit = 10 } = {}) {
    if (!query || !query.trim()) throw new Error('query is required');
    const params = { limit: Math.min(Math.max(limit, 1), 50) };
    const words = query.trim().split(/\s+/).slice(0, 6);
    const likes = words.map((w, i) => {
      params[`w${i}`] = `%${escapeLike(w)}%`;
      return `content LIKE @w${i} ESCAPE '\\'`;
    });
    const where = [`(${likes.join(' AND ')})`];
    if (scope) {
      where.push('scope = @scope');
      params.scope = scope;
    }
    if (user_id) {
      where.push('user_id = @user_id');
      params.user_id = user_id;
    }
    if (channel_id) {
      where.push('channel_id = @channel_id');
      params.channel_id = channel_id;
    }
    const rows = db
      .prepare(
        `SELECT * FROM memories WHERE ${where.join(' AND ')}
         ORDER BY pinned DESC, strength DESC, updated_at DESC LIMIT @limit`
      )
      .all(params);
    touchHits(rows.map((r) => r.id));
    return attachTags(rows);
  }

  function listMemories({ scope, user_id, channel_id, limit = 25 } = {}) {
    const where = [];
    const params = { limit: Math.min(Math.max(limit, 1), 100) };
    if (scope) {
      where.push('scope = @scope');
      params.scope = scope;
    }
    if (user_id) {
      where.push('user_id = @user_id');
      params.user_id = user_id;
    }
    if (channel_id) {
      where.push('channel_id = @channel_id');
      params.channel_id = channel_id;
    }
    const rows = db
      .prepare(
        `SELECT * FROM memories ${where.length ? `WHERE ${where.join(' AND ')}` : ''}
         ORDER BY updated_at DESC LIMIT @limit`
      )
      .all(params);
    touchHits(rows.map((r) => r.id));
    return attachTags(rows);
  }

  function touchHits(ids) {
    for (const id of ids) stmt.updateTouchHits.run({ id, now: nowIso() });
  }

  // --- Vector layer (memory_vecs): BLOB storage + JS cosine scan. ---
  // At this store's scale (hundreds of rows) a JS scan is microseconds and avoids
  // native extension risk; only revisit (sqlite-vec) if the store grows 10k+.
  // Vectors are same-model-and-dims only — rows in another space are invisible.

  function setVec(memoryId, model, dims, vec) {
    stmt.upsertVec.run(memoryId, model, dims, vec, nowIso());
  }

  function getVec(memoryId) {
    const row = stmt.getVec.get(memoryId);
    return row ? { ...row, vec: blobToVec(row.vec) } : null;
  }

  // Top-k by cosine. Returns [{ id, score }] sorted best-first, filtered to the
  // given model+dims space (a stale-space row can never surface).
  function vecSearch({ vec, model, dims, limit = 10, excludeIds = [] }) {
    const q = vec instanceof Float32Array ? vec : blobToVec(vec);
    const exclude = new Set(excludeIds);
    const hits = [];
    for (const r of stmt.vecsInSpace.all(model, dims)) {
      if (exclude.has(r.memory_id)) continue;
      const v = blobToVec(r.vec);
      if (v.length !== q.length) continue;
      hits.push({ id: r.memory_id, score: cosineSimilarity(q, v) });
    }
    hits.sort((a, b) => b.score - a.score);
    return hits.slice(0, Math.max(limit, 1));
  }

  // Rows in the given order (relevance order for search callers). With touch
  // (default) the fetch counts as a hit; pass touch:false when a caller filters
  // before returning and touches the survivors itself.
  function listByIds(ids, { touch = true } = {}) {
    const out = [];
    for (const id of ids) {
      const row = stmt.getMemory.get(id);
      if (row) out.push(row);
    }
    if (touch) touchHits(out.map((r) => r.id));
    return attachTags(out);
  }

  function vecCount() {
    return stmt.countVecs.get().n;
  }

  // --- Message cache: search corpus for the tools + the dream's friction window.

  // Upsert semantics: a re-put of an existing id with new content updates it (and
  // re-indexes) — so a backfill re-run can repair edits made while the bot was
  // down. First sight of an id inserts; same content is a no-op.
  function putMessage({ id, channel_id, channel_name = null, author_id, author_name = null, content = '', created_at, edited_at = null }) {
    id = String(id);
    content = String(content || '');
    db.transaction(() => {
      const existing = stmt.messageContent.get(id);
      if (existing) {
        if (existing.content !== content) {
          stmt.updateMessageRow.run({ id, content, edited_at: nowIso() });
          stmt.deleteFts.run(id);
          stmt.putFts.run(content, id);
        }
        return;
      }
      stmt.putMessage.run({ id, channel_id, channel_name, author_id, author_name, content, created_at, edited_at });
      stmt.putFts.run(content, id);
    })();
  }

  // Batch insert for the backfill: one transaction, many rows.
  function putMessages(rows) {
    db.transaction(() => {
      for (const r of rows) putMessage(r);
    })();
  }

  function updateMessage(id, content) {
    id = String(id);
    content = String(content || '');
    db.transaction(() => {
      // Only rows we actually have — an edit of an uncached id must not create
      // an orphan fts row invisible to search.
      const res = stmt.updateMessageRow.run({ id, content, edited_at: nowIso() });
      if (res.changes === 0) return;
      stmt.deleteFts.run(id);
      stmt.putFts.run(content, id);
    })();
  }

  function deleteMessage(id) {
    db.transaction(() => {
      stmt.deleteFts.run(String(id));
      stmt.deleteMessage.run(String(id));
    })();
  }

  function messageCount() {
    return stmt.countMessages.get().n;
  }

  // Friction-window source: cached messages after a time — NEWEST first, capped;
  // callers reverse for per-channel chronological rendering.
  function messagesSince(iso, limit) {
    return stmt.messagesSince.all(iso, limit);
  }

  // Proactive-trigger accrual: human (non-self) cached messages since the bot's
  // last cached message in a channel, plus that last-bot timestamp. The counter
  // may count other bots as conversation — accepted simplification.
  function countMessagesSinceLastBot(channelId, selfId) {
    return stmt.countSinceLastBot.get({ ch: channelId, self: selfId });
  }

  // FTS5 keyword search over the cache. `query` is free text — split into tokens
  // (FTS5 chars only) and joined as implicit ANDs; anything else would be parsed
  // as FTS5 syntax. before/after accept ISO dates or message ids.
  function ftsParams({ query, channel_id, author_id, before, after, limit, offset }) {
    const tokens = String(query)
      .split(/\s+/)
      .map((t) => t.replace(/[^\p{L}\p{N}_]/gu, ''))
      .filter(Boolean);
    const iso = (v) => {
      if (!v) return null;
      if (/^\d{15,21}$/.test(v)) return new Date(Number((BigInt(v) >> 22n) + 1420070400000n)).toISOString();
      const t = Date.parse(v);
      return Number.isFinite(t) ? new Date(t).toISOString() : null;
    };
    return {
      match: tokens.map((t) => `"${t}"`).join(' '),
      channel_id: channel_id ? String(channel_id) : null,
      author_id: author_id ? String(author_id) : null,
      before: iso(before),
      after: iso(after),
      limit: Math.min(Math.max(limit, 1), 50),
      offset: Math.max(offset, 0),
    };
  }

  function searchMessages({ query, channel_id = null, author_id = null, before = null, after = null, limit = 10, offset = 0 } = {}) {
    if (!query || !query.trim()) throw new Error('query is required');
    const params = ftsParams({ query, channel_id, author_id, before, after, limit, offset });
    if (!params.match) return [];
    return stmt.ftsSearch.all(params);
  }

  // Total hits for the same query (pagination aid for the tool).
  function countSearchMessages({ query, channel_id = null, author_id = null, before = null, after = null } = {}) {
    if (!query || !query.trim()) return 0;
    const params = ftsParams({ query, channel_id, author_id, before, after, limit: 1, offset: 0 });
    if (!params.match) return 0;
    return stmt.ftsCount.get(params).n;
  }

  function updateMemory(id, patch = {}) {
    const sets = [];
    const params = { id, now: nowIso() };
    if (patch.content != null) {
      let c = String(patch.content).trim();
      if (!c) throw new Error('memory content is empty');
      if (c.length > 2000) c = c.slice(0, 2000);
      sets.push('content = @content');
      params.content = c;
    }
    if (patch.pinned != null) {
      sets.push('pinned = @pinned');
      params.pinned = patch.pinned ? 1 : 0;
    }
    if (patch.strength != null) {
      sets.push('strength = @strength');
      params.strength = patch.strength;
    }
    if (!sets.length) return getMemory(id);
    db.prepare(`UPDATE memories SET ${sets.join(', ')}, updated_at = @now WHERE id = @id`).run(params);
    return getMemory(id);
  }

  const deleteMemory = (id) =>
    db.transaction(() => {
      stmt.deleteVec.run(id); // no FK pragma — cascade manually
      return db.prepare('DELETE FROM memories WHERE id = ?').run(id).changes > 0;
    })();

  // Dream op: a user-scoped memory that keeps proving true becomes server-wide lore.
  function promoteMemory(id) {
    db.prepare(
      `UPDATE memories SET scope = 'guild', user_id = NULL, channel_id = NULL,
       strength = MIN(strength + 0.25, 1.5), updated_at = @now WHERE id = @id`
    ).run({ id, now: nowIso() });
  }

  // Dream op: fade unimportant memories; unpinned ones below 0.2 are deleted outright.
  function decayMemory(id) {
    const row = db.prepare('SELECT pinned FROM memories WHERE id = ?').get(id);
    if (!row) return false;
    db.prepare('UPDATE memories SET strength = strength * 0.6, updated_at = @now WHERE id = @id').run({
      id,
      now: nowIso(),
    });
    const after = db.prepare('SELECT strength FROM memories WHERE id = ?').get(id);
    if (!row.pinned && after && after.strength < 0.2) return deleteMemory(id);
    return true;
  }

  function topForUsers(userIds, perUser) {
    const grouped = {};
    for (const id of userIds) grouped[id] = attachTags(stmt.userTop.all(id, perUser));
    return grouped;
  }

  return {
    writeMemory,
    getMemory,
    setMemoryUsers,
    syncMemberTags,
    clearChannelData,
    mergeMemoryUsers,
    linkUsers,
    expandUserIds,
    setVec,
    getVec,
    vecSearch,
    listByIds,
    touchHits,
    vecCount,
    listEmbeddable: () => attachTags(stmt.listEmbeddable.all()),
    listDirectory: () => stmt.listDirectory.all(),
    putMessage,
    putMessages,
    updateMessage,
    deleteMessage,
    messageCount,
    countMessagesSinceLastBot,
    messagesSince,
    searchMessages,
    countSearchMessages,

    // Union tags into a memory (used by the dream's tag-repair op): existing tags
    // survive, names filled from the member directory.
    addMemoryUsers(id, userIds) {
      const tags = [
        ...new Set((Array.isArray(userIds) ? userIds : []).map(String).filter((u) => /^\d{15,21}$/.test(u))),
      ];
      if (!tags.length) return 0;
      return db.transaction(() => {
        let n = 0;
        for (const uid of tags) {
          const u = stmt.getUser.get(uid);
          stmt.insertTag.run(id, uid, u?.username ?? null, u?.display_name ?? null);
          n++;
        }
        return n;
      })();
    },
    referenceRows: (marker) =>
      db.prepare("SELECT * FROM memories WHERE kind = 'reference' AND content LIKE ? || '%' ORDER BY id").all(marker),
    searchMemories,
    listMemories,
    updateMemory,
    deleteMemory,
    promoteMemory,
    decayMemory,
    topForUsers,
    guildTop: (limit) => attachTags(stmt.guildTop.all(limit)),
    channelTop: (channelId, limit) => attachTags(stmt.channelTop.all(channelId, limit)),
    upsertUser: (u) => stmt.upsertUser.run({ ...u, now: nowIso() }),
    touchChannelHuman: (channelId) => stmt.touchHuman.run({ id: channelId, now: nowIso() }),
    touchChannelBot: (channelId) => stmt.touchBot.run({ id: channelId, now: nowIso() }),
    getUser: (userId) => stmt.getUser.get(userId),
    getChannelState: (channelId) => stmt.getChannelState.get(channelId),
    recordLlmCall: (call) => stmt.recordLlmCall.run({ at: nowIso(), ...call }),
    startDream: () => Number(stmt.startDream.run({ now: nowIso() }).lastInsertRowid),
    finishDream: (id, stats, finishedAt) =>
      stmt.finishDream.run({ id, now: finishedAt ?? nowIso(), stats: JSON.stringify(stats ?? {}) }),
    lastDream: () => stmt.lastDream.get(),
    listUpdatedSince: (iso) => stmt.listUpdatedSince.all(iso),
    listCurateCandidates: (scope, limit = 40) => stmt.listCurateCandidates.all(scope, limit),
    listLongMemories: (minLen, limit = 20) => stmt.listLongMemories.all(minLen, limit),
    listLoreContents: (limit = 50) => stmt.listLoreContents.all(limit),
    // Per-scope row counts for the dreamer's cap check: { total, guild, channel, user }.
    stats: () => {
      const out = { total: 0, guild: 0, channel: 0, user: 0 };
      for (const r of stmt.memoryStats.all()) {
        out[r.scope] = r.n;
        out.total += r.n;
      }
      return out;
    },
    transaction: (fn) => db.transaction(fn),
  };
}
