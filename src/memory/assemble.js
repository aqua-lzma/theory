// Builds the "Things you remember" block for the system prompt from the three
// memory scopes. Trim order when over budget: person sections first, then
// channel, then guild — pinned rows survive longest because queries rank them first.
export function assembleMemoryBlock({ store, config, channelId, authorIds, authorNames }) {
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
  return block;
}

function section(title, rows) {
  if (!rows?.length) return null;
  // [id] prefixes let the model reference exactly these rows with memory_update/memory_delete.
  return `## ${title}\n${rows.map((r) => `- [${r.id}] ${r.content}`).join('\n')}`;
}
