// Slash-command surface.
//
// On boot we bulk-overwrite the application's registered commands (guild + global)
// with just ours — wiping any commands previously registered by this application.
// /flush-channel (manage-server or application owner) empties a channel's
// channel-scoped memories and resets its channel state: theory's "context window"
// for that channel.
import { PermissionsBitField } from 'discord.js';

const FLUSH_OPTIONS = [
  {
    name: 'channel',
    description: 'Channel to clear (defaults to this one)',
    type: 7,
    required: false,
  },
];

export async function registerCommands({ client, config, log }) {
  const rest = client.rest;
  const appId = client.application.id;
  // wipe global (bot-wide) commands
  await rest.put(`/applications/${appId}/commands`, { body: [] });
  if (!config.guildId) {
    log.warn('guildId not set — no guild slash commands registered');
    return;
  }
  // wipe + replace guild commands with just ours
  const flush = {
    name: 'flush-channel',
    type: 1,
    description: `Empty ${config.persona.name}'s channel memory and channel state for a channel`,
    options: FLUSH_OPTIONS,
    // No default_member_permissions: visible to everyone, gated in-handler
    // (manage-server or application owner). Discord hides commands whose default
    // permission a user lacks — which hid it from the owner.
  };
  await rest.put(`/applications/${appId}/guilds/${config.guildId}/commands`, { body: [flush] });
  log.info({ guild: config.guildId }, 'slash commands registered (global cleared, flush-channel installed)');
}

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
        content: `cleared ${cleared.memories} channel memories and cut the context window for #${target.name} — everything older is invisible now.`,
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
