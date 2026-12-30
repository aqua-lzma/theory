// Builds the "Things you remember" block for the system prompt from the three
// memory scopes. Trim order when over budget: person sections first, then
// channel, then guild — pinned rows survive longest because queries rank them first.
// `relatedRows` (optional, embedding-searched by pipeline.js) fill leftover budget
// as a "Related" section after the deterministic sections — relevance injection,
// never at the cost of the deterministic rows, and presence-gated like the rest.
export function assembleMemoryBlock({ store, config, channelId, authorIds, authorNames, relatedRows = [] }) {
  const m = config.memory;
  const parts = [];

  // Presence gating with identity expansion: memories tagged with users only
  // surface when one of those users (or their linked alts) is among the authors
  // of the recent messages. Untagged rows always surface.
  const present = [...new Set([...authorIds, ...store.expandUserIds(authorIds)])];
  const isLive = (row) => !row.users?.length || row.users.some((u) => present.includes(u));

  const guild = section('Server memory (long-term)', store.guildTop(m.guildTop).filter(isLive));
  if (guild) parts.push(guild);

  const channel = section('Channel memory (recent)', store.channelTop(channelId, m.channelTop).filter(isLive));
  if (channel) parts.push(channel);

  for (const id of authorIds) {
    const rows = store.topForUsers([id], m.perUserTop)[id] || [];
    const name = authorNames?.get?.(id) || id;
    const s = section(`Person: ${name} (id ${id})`, rows);
    if (s) parts.push(s);
  }

  let block = parts.join('\n\n');
  while (block.length > m.budgetChars && parts.length > 1) {
    parts.pop();
    block = parts.join('\n\n');
  }
  if (block.length > m.budgetChars) block = block.slice(0, m.budgetChars) + '\n- …';

  const relatedTop = config.embedding?.related ?? 0;
  if (relatedTop > 0 && relatedRows.length) {
    const includedIds = new Set([...block.matchAll(/- \[(\d+)\]/g)].map((x) => x[1]));
    const fresh = relatedRows
      .filter((r) => !includedIds.has(String(r.id)) && isLive(r))
      .slice(0, relatedTop);
    const room = m.budgetChars - block.length;
    if (fresh.length && room > 40) {
      const lines = [];
      let used = 0;
      for (const r of fresh) {
        const line = `- [${r.id}] ${r.content}`;
        if (used + line.length + 1 > room) break;
        lines.push(line);
        used += line.length + 1;
      }
      if (lines.length) block += `\n\n## Related (surfaced by relevance)\n${lines.join('\n')}`;
    }
  }
  return block;
}

function section(title, rows) {
  if (!rows?.length) return null;
  // [id] prefixes let the model reference exactly these rows with memory_update/memory_delete.
  return `## ${title}\n${rows.map((r) => `- [${r.id}] ${r.content}`).join('\n')}`;
}
