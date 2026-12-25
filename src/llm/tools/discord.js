// Discord API tools exposed to the model: search (guild-wide + per-channel),
// single-message fetch, vision lookup, user lookup, reactions. All calls go
// through the bot account, so Discord permissions apply naturally.
// POC note: per-channel search scans the last 100 messages in-process.
import { Routes } from 'discord.js';

const DISCORD_EPOCH = 1420070400000n;

// Accepts a snowflake id or an ISO-ish date and returns a snowflake for fetch options.
export function dateOrSnowflakeToSnowflake(value) {
  if (value == null || value === '') return undefined;
  const str = String(value).trim();
  if (/^\d{15,21}$/.test(str)) return str;
  const ms = Date.parse(str);
  if (Number.isNaN(ms)) throw new Error(`cannot interpret "${value}" as a date or message id`);
  return ((BigInt(ms) - DISCORD_EPOCH) << 22n).toString();
}

function compactMessage(m) {
  return {
    id: m.id,
    channel_id: m.channelId,
    author: m.member?.displayName || m.author.globalName || m.author.username,
    author_id: m.author.id,
    bot: m.author.bot,
    time: m.createdAt.toISOString(),
    content: (m.content || '').slice(0, 400),
  };
}

// Discord's search endpoint expects ISO timestamps in before/after (unlike the
// history routes, which take snowflakes).
function snowflakeToIso(sf) {
  return new Date(Number((BigInt(sf) >> 22n) + DISCORD_EPOCH)).toISOString();
}

export function createDiscordTools(ctx) {
  const { client, config, llm, current } = ctx;

  async function resolveChannel(channelId) {
    if (!channelId) return current.channel;
    const channel = await client.channels.fetch(channelId).catch(() => null);
    if (!channel) throw new Error(`channel ${channelId} not found or not accessible`);
    return channel;
  }

  async function fetchHistory(channel, options) {
    if (!channel.isTextBased()) throw new Error('that channel does not contain messages');
    return channel.messages.fetch(options);
  }

  return [
    {
      name: 'search_messages',
      description:
        'Search messages. Without channel_id: searches the WHOLE GUILD via Discord search — 25 results per page (paginate with page; the response includes total_results). With channel_id: scans that channel\'s last 100 messages instead. Both accept author_id and time bounds (before/after as ISO date or message id).',
      parameters: {
        type: 'object',
        properties: {
          query: { type: 'string', description: 'Text to look for.' },
          channel_id: { type: 'string', description: 'Restrict to one channel (scans its last 100 messages).' },
          author_id: { type: 'string', description: 'Only messages from this user id.' },
          before: { type: 'string', description: 'Only messages before this — ISO date or message id.' },
          after: { type: 'string', description: 'Only messages after this — ISO date or message id.' },
          limit: { type: 'integer', description: 'Max results (default 10, max 25).' },
          page: { type: 'integer', description: 'Guild search: 0-based page of 25 results.' },
        },
        required: ['query'],
      },
      handler: async ({ query, channel_id, author_id, before, after, limit = 10, page = 0 }) => {
        if (!query || !query.trim()) throw new Error('query is required');

        if (channel_id) {
          // per-channel: scan the last 100 messages in-process
          const channel = await resolveChannel(channel_id);
          const fetched = await fetchHistory(channel, { limit: 100 });
          const needle = query.toLowerCase();
          let hits = [...fetched.values()].filter((m) => (m.content || '').toLowerCase().includes(needle));
          if (author_id) hits = hits.filter((m) => m.author.id === String(author_id));
          const b = dateOrSnowflakeToSnowflake(before);
          if (b) hits = hits.filter((m) => m.id < b);
          const a = dateOrSnowflakeToSnowflake(after);
          if (a) hits = hits.filter((m) => m.id > a);
          hits.sort((x, y) => y.createdTimestamp - x.createdTimestamp);
          hits = hits.slice(0, Math.min(Math.max(limit, 1), 25));
          return { mode: 'channel-scan', count: hits.length, results: hits.map(compactMessage) };
        }

        // guild-wide: Discord search endpoint (25 per page)
        const guild = current.guild;
        const params = new URLSearchParams({ content: query });
        if (author_id) params.set('author_id', String(author_id));
        const b = dateOrSnowflakeToSnowflake(before);
        if (b) params.set('before', snowflakeToIso(b));
        const a = dateOrSnowflakeToSnowflake(after);
        if (a) params.set('after', snowflakeToIso(a));
        params.set('offset', String(Math.max(page, 0) * 25));

        const res = await client.rest.get(`/guilds/${guild.id}/messages/search?${params}`);
        const flat = (res.messages || []).map((m) => (Array.isArray(m) ? m[0] : m));
        return {
          mode: 'guild-search',
          total_results: res.total_results ?? flat.length,
          page: Math.max(page, 0),
          count: flat.length,
          results: flat.map((m) => ({
            id: m.id,
            channel_id: m.channel_id,
            author: m.author?.username,
            author_id: m.author?.id,
            bot: m.author?.bot,
            time: m.timestamp,
            content: (m.content || '').slice(0, 400),
          })),
        };
      },
    },
    {
      name: 'read_channel',
      description:
        'Read the recent messages of any channel you have access to (defaults to the current one). Use this to catch up on a different channel.',
      parameters: {
        type: 'object',
        properties: {
          channel_id: { type: 'string', description: 'Channel to read. Defaults to the current channel.' },
          limit: { type: 'integer', description: 'How many recent messages (default 30, max 100).' },
          before: { type: 'string', description: 'Read messages before this — ISO date or message id.' },
        },
      },
      handler: async ({ channel_id, limit = 30, before }) => {
        const channel = await resolveChannel(channel_id);
        const options = { limit: Math.min(Math.max(limit, 1), 100) };
        const b = dateOrSnowflakeToSnowflake(before);
        if (b) options.before = b;
        const fetched = await fetchHistory(channel, options);
        const ordered = [...fetched.values()].sort((x, y) => x.createdTimestamp - y.createdTimestamp);
        return { channel: `#${channel.name}`, count: ordered.length, messages: ordered.map(compactMessage) };
      },
    },
    {
      name: 'get_message',
      description:
        'Fetch ONE message in full: complete text (untruncated), attachment URLs and types, embed summaries, stickers, and any custom emojis it uses (with ids and CDN urls — feed those to look_at_image to see them).',
      parameters: {
        type: 'object',
        properties: {
          message_id: { type: 'string', description: 'Message id.' },
          channel_id: { type: 'string', description: 'Channel holding the message. Defaults to the current channel.' },
        },
        required: ['message_id'],
      },
      handler: async ({ message_id, channel_id }) => {
        const channel = await resolveChannel(channel_id);
        const m = await channel.messages.fetch(String(message_id));
        const emojis = [];
        for (const match of (m.content || '').matchAll(/<a?:([A-Za-z0-9_~]+):(\d+)>/g)) {
          emojis.push({ name: match[1], id: match[2], url: `https://cdn.discordapp.com/emojis/${match[2]}.png` });
        }
        return {
          id: m.id,
          channel_id: m.channelId,
          author: m.member?.displayName || m.author.globalName || m.author.username,
          author_id: m.author.id,
          bot: m.author.bot,
          time: m.createdAt.toISOString(),
          content: m.content || '',
          attachments: [...m.attachments.values()].map((a) => ({
            url: a.url,
            name: a.name,
            content_type: a.contentType || null,
          })),
          embeds: m.embeds.map((e) => ({
            title: e.title || null,
            description: e.description || null,
            url: e.url || null,
            image: e.image?.url || null,
          })),
          stickers: [...m.stickers.values()].map((s) => ({ name: s.name, id: s.id, url: s.url })),
          emojis,
        };
      },
    },
    {
      name: 'look_at_image',
      description:
        'Look at an image with your vision model and get a description. Use for pictures posted in chat (get their URLs with get_message), avatars (get_user), or emoji images. No video.',
      parameters: {
        type: 'object',
        properties: {
          url: { type: 'string', description: 'Direct image URL (png/jpg/webp/gif).' },
          question: { type: 'string', description: 'What you want to know about it. Defaults to a full description.' },
        },
        required: ['url'],
      },
      handler: async ({ url, question }) => {
        if (!/^https:\/\//i.test(String(url))) throw new Error('url must be an https image url');
        const res = await llm.chat({
          purpose: 'vision',
          model: config.model.visionModel || config.model.id,
          temperature: 0.3,
          maxTokens: 600,
          messages: [
            {
              role: 'user',
              content: [
                {
                  type: 'text',
                  text: question || 'Describe this image: what or who is depicted, any text in it, and the overall vibe.',
                },
                { type: 'image_url', image_url: { url } },
              ],
            },
          ],
        });
        return { description: (res.choices?.[0]?.message?.content || '').trim() };
      },
    },
    {
      name: 'get_user',
      description:
        "Look up a Discord user by numeric id: avatar, current status (fetched on request), nickname, roles, join date. Pass the ids you see next to names in the transcript.",
      parameters: {
        type: 'object',
        properties: {
          user_id: { type: 'string', description: 'Discord user id (17-20 digits).' },
        },
        required: ['user_id'],
      },
      handler: async ({ user_id }) => {
        if (!/^\d{15,21}$/.test(String(user_id))) throw new Error('user_id must be a Discord user id');
        const guild = ctx.current.guild;
        const id = String(user_id);
        let member = null;
        try {
          member = await guild.members.fetch(id);
        } catch {
          // not a member of this guild (or hidden) — fall back to the raw user
        }
        const user = member?.user ?? (await client.users.fetch(id));
        // Status is fetched on demand (REST with_presences) instead of gateway
        // presence updates. Discord only includes it when the app's Presence intent
        // toggle is granted — otherwise we degrade to "unknown".
        let status = 'unknown';
        let activities = [];
        try {
          const raw = await client.rest.get(Routes.guildMember(guild.id, id) + '?with_presences=true');
          status = raw.presence?.status ?? 'unknown';
          activities = (raw.presence?.activities ?? []).map((a) => (a.details ? `${a.name} (${a.details})` : a.name));
        } catch {
          // presence unavailable for this app — fine
        }
        return {
          id: user.id,
          username: user.username,
          display_name: member?.displayName || user.globalName || user.username,
          bot: user.bot,
          avatar_url: user.displayAvatarURL({ size: 256 }),
          nickname: member?.nickname ?? null,
          roles: member ? member.roles.cache.map((r) => r.name).filter((n) => n !== '@everyone') : [],
          joined_at: member?.joinedAt?.toISOString() ?? null,
          status,
          activities,
        };
      },
    },
    {
      name: 'react',
      description:
        'React to a message with an emoji — a lightweight way to acknowledge something without a full message. emoji is unicode (👍) or custom (<:name:id>).',
      parameters: {
        type: 'object',
        properties: {
          message_id: { type: 'string', description: 'Message to react to.' },
          channel_id: { type: 'string', description: 'Channel holding the message. Defaults to the current channel.' },
          emoji: { type: 'string', description: 'Unicode emoji or custom emoji.' },
        },
        required: ['message_id', 'emoji'],
      },
      handler: async ({ message_id, channel_id, emoji }) => {
        if (!emoji) throw new Error('emoji is required');
        if (config.dryRun) return { ok: true, dryRun: true, emoji };
        const channel = await resolveChannel(channel_id);
        const message = await channel.messages.fetch(String(message_id));
        await message.react(emoji);
        return { ok: true, message_id, emoji };
      },
    },
  ];
}
