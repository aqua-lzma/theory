// Proactive trigger: every intervalMinutes, roll `chance`; if it hits AND the room
// is alive (enough recent human messages) AND the bot's cooldown has passed,
// enqueue a proactive generation. Default: every 8h, 20% chance.
export function startProactive({ config, log, client, store, enqueue }) {
  const p = config.proactive;
  if (!p.enabled || !p.chance) return null;

  const tickMs = Math.max(p.intervalMinutes, 1) * 60_000;
  log.info({ everyMinutes: p.intervalMinutes, chance: p.chance }, 'proactive trigger armed');

  const timer = setInterval(() => {
    attemptRoll({ config, log, client, store, enqueue }).catch((err) =>
      log.error({ err }, 'proactive roll failed')
    );
  }, tickMs);
  timer.unref?.();
  return timer;
}

async function attemptRoll({ config, log, client, store, enqueue }) {
  const p = config.proactive;
  if (Math.random() >= p.chance) return;

  const channelId = p.channelId || config.channels.allowed[0] || config.channels.watched[0];
  if (!channelId) {
    log.warn('proactive: no target channel — set proactive.channelId in config.json');
    return;
  }
  const channel = await client.channels.fetch(channelId).catch(() => null);
  if (!channel?.isTextBased()) {
    log.warn({ channelId }, 'proactive: channel unavailable');
    return;
  }

  // Guardrail 1: the room must be alive — enough human messages recently.
  const now = Date.now();
  const windowMs = p.humanActivityWindowMinutes * 60_000;
  const fetched = await channel.messages.fetch({ limit: 50 }).catch(() => null);
  const humanRecent = fetched
    ? [...fetched.values()].filter((m) => !m.author.bot && now - m.createdTimestamp < windowMs)
    : [];
  if (humanRecent.length < p.minHumanMessages) {
    log.info({ humanMessages: humanRecent.length, needed: p.minHumanMessages }, 'proactive: room too quiet');
    return;
  }

  // Guardrail 2: per-channel cooldown since the bot's last message.
  const state = store.getChannelState(channelId);
  if (state?.last_bot_message_at) {
    const sinceMin = (now - Date.parse(state.last_bot_message_at)) / 60_000;
    if (sinceMin < p.cooldownMinutes) {
      log.info({ sinceMin: Math.round(sinceMin) }, 'proactive: cooldown active');
      return;
    }
  }

  log.info({ channelId }, 'proactive: speaking up');
  enqueue({ channel, trigger: 'proactive' });
}
