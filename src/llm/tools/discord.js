// Discord API tools exposed to the model: search/read history, user lookup,
// channel listing, reactions. All calls go through the bot account, so Discord
// permissions apply naturally. POC search scans recent history in-process.
import { ChannelType, Routes } from 'discord.js';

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

const TYPE_NAMES = {
  [ChannelType.GuildText]: 'text',
  [ChannelType.GuildAnnouncement]: 'announcement',
  [ChannelType.GuildVoice]: 'voice',
  [ChannelType.GuildCategory]: 'category',
  [ChannelType.GuildForum]: 'forum',
  [ChannelType.GuildStageVoice]: 'stage',
};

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

export function createDiscordTools(ctx) {
  const { client, config, current } = ctx;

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
        'Search recent history of a Discord channel for messages containing the query (case-insensitive, all words must appear). Scans roughly the last few hundred messages; use author_id, before or after to narrow. Returns message ids, authors and content.',
      parameters: {
        type: 'object',
        properties: {
          query: { type: 'string', description: 'Text to look for.' },
          channel_id: { type: 'string', description: 'Channel to search. Defaults to the current channel.' },
          author_id: { type: 'string', description: 'Only messages from this user id.' },
          before: { type: 'string', description: 'Only messages before this — ISO date or message id.' },
          after: { type: 'string', description: 'Only messages after this — ISO date or message id.' },
          limit: { type: 'integer', description: 'Max results (default 10, max 25).' },
        },
        required: ['query'],
      },
      handler: async ({ query, channel_id, author_id, before, after, limit = 10 }) => {
        if (!query || !query.trim()) throw new Error('query is required');
        const channel = await resolveChannel(channel_id);
        const options = { limit: Math.min(config.tools.searchScan, 500) };
        const b = dateOrSnowflakeToSnowflake(before);
        if (b) options.before = b;
        const a = dateOrSnowflakeToSnowflake(after);
        if (a) options.after = a;
        const fetched = await fetchHistory(channel, options);
        const needle = query.toLowerCase();
        const hits = [...fetched.values()]
          .filter((m) => (m.content || '').toLowerCase().includes(needle))
          .filter((m) => !author_id || m.author.id === String(author_id))
          .sort((x, y) => y.createdTimestamp - x.createdTimestamp)
          .slice(0, Math.min(Math.max(limit, 1), 25));
        return { count: hits.length, results: hits.map(compactMessage) };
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
        const guild = current.guild;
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
      name: 'list_channels',
      description:
        'List the channels in the server you can see, with ids, names, types and topics, plus the server\'s custom emoji names (usable in messages as :name: and in react).',
      parameters: { type: 'object', properties: {} },
      handler: async () => {
        const channels = [...current.guild.channels.cache.values()]
          .filter((c) => c.viewable)
          .sort((a, b) => a.rawPosition - b.rawPosition)
          .map((c) => ({ id: c.id, name: c.name, type: TYPE_NAMES[c.type] || 'other', topic: c.topic ?? undefined }));
        const emojis = [...current.guild.emojis.cache.values()].slice(0, 200).map((e) => `:${e.name}:`);
        return { count: channels.length, channels, emojis };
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
        const channel = await resolveChannel(channel_id);
        const message = await channel.messages.fetch(String(message_id));
        await message.react(emoji);
        return { ok: true, message_id, emoji };
      },
    },
  ];
}
