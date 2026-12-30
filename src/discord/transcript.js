// Turns raw channel history into the transcript the model reads.
// Two passes: collect names (authors + parsed @mentions) first, then format so
// mentions anywhere in the window render as @Name. Pure function is exported for tests.
function pad(n) {
  return String(n).padStart(2, '0');
}

function formatTimestamp(date) {
  const now = new Date();
  const sameDay =
    date.getFullYear() === now.getFullYear() && date.getMonth() === now.getMonth() && date.getDate() === now.getDate();
  const time = `${pad(date.getHours())}:${pad(date.getMinutes())}`;
  return sameDay ? time : `${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${time}`;
}

function displayName(msg) {
  return msg.member?.displayName || msg.author.globalName || msg.author.username;
}

export function formatTranscript(orderedMessages, { maxChars = 300, selfId = null, mentionNames } = {}) {
  const names = mentionNames instanceof Map ? mentionNames : new Map();
  for (const msg of orderedMessages) {
    names.set(msg.author.id, displayName(msg));
    if (msg.mentions?.users) {
      for (const [id, user] of msg.mentions.users) {
        // Nickname first so mention targets render exactly like author lines do.
        const member = msg.mentions.members?.get(id);
        names.set(id, member?.displayName || user.globalName || user.username);
      }
    }
  }

  const byId = new Map(orderedMessages.map((m) => [m.id, m]));
  const resolveMentions = (content) =>
    content.replace(/<@!?(\d+)>/g, (raw, id) => (names.has(id) ? `@${names.get(id)}` : raw));

  const lines = [];
  for (const msg of orderedMessages) {
    const name = displayName(msg);
    const tags = [];
    if (msg.author.bot) tags.push('bot');
    if (selfId && msg.author.id === selfId) tags.push('you');

    let content = resolveMentions(msg.content || '');
    if (msg.attachments?.size) {
      content += `${content ? ' ' : ''}[attachment: ${[...msg.attachments.values()].map((a) => a.name).join(', ')}]`;
    }
    if (msg.embeds?.length) {
      content += `${content ? ' ' : ''}[embed${msg.embeds[0].title ? `: ${msg.embeds[0].title}` : ''}]`;
    }
    if (content.length > maxChars) content = content.slice(0, maxChars - 1) + '…';

    let reply = '';
    const refId = msg.reference?.messageId;
    if (refId && byId.has(refId)) reply = ` ↪ replying to ${displayName(byId.get(refId))}`;

    lines.push(
      `[${formatTimestamp(new Date(msg.createdTimestamp))}] ${name} (${msg.author.id})${
        tags.length ? ` [${tags.join(',')}]` : ''
      }${reply}: ${content || '(no text)'}`
    );
  }
  return lines.join('\n');
}

export async function buildTranscript({ channel, limit, maxChars, selfId, selfName, afterMs = 0 }) {
  const fetched = await channel.messages.fetch({ limit });
  // A /flush-channel stamp cuts the context window: everything older is invisible.
  const ordered = [...fetched.values()]
    .filter((m) => m.createdTimestamp > afterMs)
    .sort((a, b) => a.createdTimestamp - b.createdTimestamp);
  const names = new Map(selfId ? [[selfId, selfName || 'you']] : []);
  const text = formatTranscript(ordered, { maxChars, selfId, mentionNames: names });
  const authorIds = [...new Set(ordered.filter((m) => !m.author.bot).map((m) => m.author.id))];
  const authorNames = new Map(ordered.map((m) => [m.author.id, displayName(m)]));
  // `names` covers every id visible in the window (authors + mention targets) and
  // is what outgoing pings resolve against — someone mentioned but never speaking
  // can still be pinged.
  return { text, ordered, authorIds, authorNames, names };
}
