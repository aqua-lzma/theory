// Slash-command surface.
//
// On boot we bulk-overwrite the application's registered commands (guild + global)
// with just ours — wiping any commands left behind by the predecessor bot on the
// same application. /flush-channel (manage-server or application owner) empties a
// channel's channel-scoped memories and resets its channel state: theory's
// "context window" for that channel.
import { PermissionsBitField } from 'discord.js';

const FLUSH = {
  name: 'flush-channel',
  type: 1,
  description: "Empty theory's channel memory and channel state for a channel",
  options: [
    {
      name: 'channel',
      description: 'Channel to clear (defaults to this one)',
      type: 7,
      required: false,
    },
  ],
  default_member_permissions: PermissionsBitField.Flags.ManageGuild.toString(),
};

// The application owner can always use the command, regardless of role setup.
let appOwnerId = null;
async function getOwnerId(client) {
  if (appOwnerId) return appOwnerId;
  try {
    const app = await client.rest.get('/oauth2/applications/@me');
    appOwnerId = app.owner?.id ?? null;
  } catch {
    appOwnerId = null;
  }
  return appOwnerId;
}

export async function registerCommands({ client, config, log }) {
  const rest = client.rest;
  const appId = client.application.id;
  // wipe global (bot-wide) commands
  await rest.put(`/applications/${appId}/commands`, { body: [] });
  // wipe + replace guild commands with just ours
  await rest.put(`/applications/${appId}/guilds/${config.guildId}/commands`, { body: [FLUSH] });
  log.info({ guild: config.guildId }, 'slash commands registered (global cleared, flush-channel installed)');
}

export function attachCommandHandler({ client, config, log, store }) {
  client.on('interactionCreate', async (interaction) => {
    try {
      if (!interaction.isChatInputCommand() || interaction.commandName !== 'flush-channel') return;

      const ownerId = await getOwnerId(client);
      const isOwner = ownerId && interaction.user.id === ownerId;
      const isManager = interaction.memberPermissions?.has(PermissionsBitField.Flags.ManageGuild);
      if (!isOwner && !isManager) {
        await interaction.reply({ content: 'needs manage-server permission.', ephemeral: true });
        return;
      }

      const target = interaction.options.getChannel('channel') ?? interaction.channel;
      const cleared = store.clearChannelData(target.id);
      log.info(
        { channel: target.id, memories: cleared.memories, by: interaction.user.id },
        'flush-channel executed'
      );
      await interaction.reply({
        content: `cleared ${cleared.memories} channel memories and reset channel state for #${target.name}.`,
        ephemeral: true,
      });
    } catch (err) {
      log.error({ err }, 'slash command failed');
      if (interaction.isRepliable() && !interaction.replied) {
        await interaction.reply({ content: `failed: ${err.message}`, ephemeral: true }).catch(() => {});
      }
    }
  });
}
