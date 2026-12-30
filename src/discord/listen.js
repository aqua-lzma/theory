// messageCreate/update/delete listeners: cache every message (the search corpus
// + the dream's friction window), track users + channel activity, detect
// @mentions in allowed channels, enqueue generation jobs. Any error here must not
// crash the bot.
import { Events } from 'discord.js';

export function attachListeners({ client, config, log, store, enqueue, proactive = null }) {
  client.on(Events.MessageCreate, async (msg) => {
    try {
      // Cache first — bot messages too (they are search + friction-window context).
      if (msg.guild) {
        try {
          store.putMessage({
            id: msg.id,
            channel_id: msg.channelId,
            channel_name: msg.channel?.name ?? null,
            author_id: msg.author?.id,
            author_name: msg.member?.displayName || msg.author?.globalName || msg.author?.username || null,
            content: msg.content || '',
            created_at: new Date(msg.createdTimestamp).toISOString(),
          });
        } catch (err) {
          log.warn({ err: err.message }, 'message cache insert failed');
        }
      }

      if (msg.author?.bot) return;
      if (!msg.guild) return; // guild-only POC

      store.upsertUser({
        user_id: msg.author.id,
        username: msg.author.username,
        display_name: msg.member?.displayName || msg.author.globalName || msg.author.username,
        avatar_url: msg.author.displayAvatarURL({ size: 128 }),
      });
      store.touchChannelHuman(msg.channelId);

      // Gate: empty allowed list = every channel the bot can see. Outside the
      // gate nothing triggers (mentions, replies, proactive) — messages are
      // still cached above for search + friction-window context.
      const allowAll = config.channels.allowed.length === 0;
      if (!allowAll && !config.channels.allowed.includes(msg.channelId)) return;

      // Trigger: explicit @mention OR a reply to one of the bot's messages —
      // a reply is essentially an @. Mentions never also roll the proactive
      // chance; every other human message in an allowed channel does.
      let via = null;
      if (msg.mentions.has(client.user)) via = 'mention';
      else if (msg.reference?.messageId) {
        try {
          const ref = await msg.channel.messages.fetch(msg.reference.messageId);
          if (ref.author.id === client.user.id) via = 'reply';
        } catch {
          // referenced message unavailable — not a trigger
        }
      }
      if (via) {
        log.info({ channel: msg.channelId, author: msg.author.id, via }, 'trigger received');
        enqueue({ channel: msg.channel, trigger: 'mention', triggerMessage: msg, via });
        return;
      }

      // Proactive accrual: rising chance per message since the bot's last here.
      proactive?.noteChannelMessage({ channel: msg.channel, selfId: client.user.id });
    } catch (err) {
      log.error({ err }, 'message handler failed');
    }
  });

  client.on(Events.MessageUpdate, (msg) => {
    try {
      if (!msg.guild || msg.content === undefined || msg.content === null) return;
      store.updateMessage(msg.id, msg.content);
    } catch (err) {
      log.warn({ err: err.message }, 'message cache update failed');
    }
  });

  client.on(Events.MessageDelete, (msg) => {
    try {
      if (!msg.guild || !msg.id) return;
      store.deleteMessage(msg.id);
    } catch (err) {
      log.warn({ err: err.message }, 'message cache delete failed');
    }
  });
}
