// Gateway client. Intents kept minimal by design: presence/status is fetched on
// demand via REST (with_presences) instead of listening to gateway updates, so
// the Server Members and Presence privileged intents are never requested.
// Message Content IS privileged and must be enabled in the Developer Portal.
import { Client, Events, GatewayIntentBits } from 'discord.js';

export function createClient({ config, log }) {
  const client = new Client({
    intents: [
      GatewayIntentBits.Guilds,
      GatewayIntentBits.GuildMessages,
      GatewayIntentBits.MessageContent,
    ],
  });

  client.once(Events.ClientReady, (c) => {
    log.info({ bot: c.user.tag }, 'discord connected');
    if (config.guildId && !c.guilds.cache.has(config.guildId)) {
      log.error(`Bot is not a member of guild ${config.guildId} — invite it and check the id in config.json`);
    }
    if (config.channels.allowed.length === 0) {
      log.info('mentions allowed in every channel the bot can see');
    }
    for (const id of config.channels.allowed) {
      const ch = c.channels.cache.get(id);
      if (!ch) log.warn({ id }, 'allowed channel not visible to the bot — check the id');
      else log.info({ id, name: `#${ch.name}` }, 'listening for mentions');
    }
  });

  client.on(Events.Error, (err) => log.error({ err }, 'discord client error'));
  client.on(Events.Warn, (msg) => log.warn({ msg }, 'discord warn'));

  return client;
}
