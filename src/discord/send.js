// Outgoing message plumbing: chunk to Discord's 2000-char limit, resolve @Name pings
// to real mentions, optional typing indicator + human-ish delay, DRY_RUN support.
export function chunkMessage(text, limit = 2000) {
  if (text.length <= limit) return [text];
  const chunks = [];
  let buf = '';
  for (const line of text.split('\n')) {
    if (line.length > limit) {
      if (buf) {
        chunks.push(buf);
        buf = '';
      }
      for (let i = 0; i < line.length; i += limit) chunks.push(line.slice(i, i + limit));
      continue;
    }
    if (buf && buf.length + 1 + line.length > limit) {
      chunks.push(buf);
      buf = line;
    } else {
      buf = buf ? `${buf}\n${line}` : line;
    }
  }
  if (buf) chunks.push(buf);
  return chunks;
}

// The model writes @DisplayName from the transcript; this converts those to real
// Discord mentions (<@id>) so pings actually notify. Longest names match first;
// @everyone/@here are never rewritten.
export function resolvePings(text, idNames) {
  if (!(idNames instanceof Map) || !idNames.size) return text;
  let out = text;
  for (const [id, name] of [...idNames.entries()].sort((a, b) => String(b[1]).length - String(a[1]).length)) {
    if (!name) continue;
    if (String(name).toLowerCase() === 'everyone' || String(name).toLowerCase() === 'here') continue;
    const esc = String(name).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    out = out.replace(new RegExp(`@${esc}(?!\\w)`, 'gi'), `<@${id}>`);
  }
  return out;
}

export async function sendPersonaMessage({ channel, text, triggerMessage, config, dryRun, log, idNames }) {
  if (!text || !text.trim()) return null;
  text = resolvePings(text, idNames);

  let chunks = chunkMessage(text, 1900); // safety margin under Discord's 2000
  if (chunks.length > config.send.maxChunks) {
    log.warn({ wanted: chunks.length, max: config.send.maxChunks }, 'message truncated to max chunks');
    chunks = chunks.slice(0, config.send.maxChunks);
    chunks[chunks.length - 1] += ' …';
  }

  if (dryRun) {
    log.info({ channel: channel.id, chunks }, 'DRY RUN — would send');
    return null;
  }

  if (config.send.typing) channel.sendTyping().catch(() => {});
  const delay =
    config.send.minDelayMs + Math.random() * Math.max(config.send.maxDelayMs - config.send.minDelayMs, 0);
  await new Promise((resolve) => setTimeout(resolve, delay));

  let last = null;
  for (let i = 0; i < chunks.length; i++) {
    last = i === 0 && triggerMessage ? await triggerMessage.reply(chunks[i]) : await channel.send(chunks[i]);
  }
  return last;
}
