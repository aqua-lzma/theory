// messageCreate listener: tracks users + channel activity, detects @mentions in
// allowed channels, enqueues generation jobs. Any error here must not crash the bot.
import { Events } from 'discord.js';

export function attachListeners({ client, config, log, store, enqueue }) {
  client.on(Events.MessageCreate, async (msg) => {
    try {
      if (msg.author.bot) return;
      if (!msg.guild) return; // guild-only POC

      store.upsertUser({
        user_id: msg.author.id,
        username: msg.author.username,
        display_name: msg.member?.displayName || msg.author.globalName || msg.author.username,
        avatar_url: msg.author.displayAvatarURL({ size: 128 }),
      });
      store.touchChannelHuman(msg.channelId);

      // Empty allowed list = every channel the bot can see.
      const allowAll = config.channels.allowed.length === 0;
      if (!allowAll && !config.channels.allowed.includes(msg.channelId)) return;

      // Trigger: explicit @mention OR a reply to one of the bot's messages —
      // a reply is essentially an @.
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
      if (!via) return;

      log.info({ channel: msg.channelId, author: msg.author.id, via }, 'trigger received');
      enqueue({ channel: msg.channel, trigger: 'mention', triggerMessage: msg, via });
    } catch (err) {
      log.error({ err }, 'message handler failed');
    }
  });
}
