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
      if (!msg.mentions.has(client.user)) return;

      log.info({ channel: msg.channelId, author: msg.author.id }, 'mention received');
      enqueue({ channel: msg.channel, trigger: 'mention', triggerMessage: msg });
    } catch (err) {
      log.error({ err }, 'message handler failed');
    }
  });
}
