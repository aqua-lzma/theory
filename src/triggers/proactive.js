// Proactive trigger, message-count-driven (no interval timer): every human
// message in an allowed channel rolls dice with a chance that rises with the
// number of messages since the bot's last message in that channel —
// p(n) = min(maxChancePct, baseChancePct * n). Busy rooms reach a given n
// sooner, so the cadence self-adjusts to channel activity; a quiet room simply
// never accrues chance. Silence (the model choosing not to speak) does not
// reset the accrual — only an actual send does.
//
// Calibration: fires renew every E[N] ≈ sqrt(pi / (2·base)) messages (uncapped
// regime), so a channel with λ human messages/hour fires λ/E[N] times per hour.
// The default base 0.012% puts E[N] ≈ 115 messages — roughly one fire per 4h at
// a 32 msg/h room, one per ~2.5 days at a 2 msg/h room. Per-channel overrides
// live in config.proactive.channels (private config — channel ids never hit git).
const DEFAULTS = { baseChancePct: 0.012, maxChancePct: 10, minIntervalMinutes: 120, disabled: false };

// Pure: the fire probability (0..1) at n messages since the bot's last message.
export function proactiveChance(n, { baseChancePct, maxChancePct }) {
  if (!(n > 0)) return 0;
  return Math.min(maxChancePct, baseChancePct * n) / 100;
}

// Pure: merge the per-channel override (config.proactive.channels[id]) over the
// global proactive defaults.
export function resolveProactiveChannel(p, channelId) {
  const o = p?.channels?.[channelId] ?? {};
  return {
    baseChancePct: o.baseChancePct ?? p?.baseChancePct ?? DEFAULTS.baseChancePct,
    maxChancePct: o.maxChancePct ?? p?.maxChancePct ?? DEFAULTS.maxChancePct,
    minIntervalMinutes: o.minIntervalMinutes ?? p?.minIntervalMinutes ?? DEFAULTS.minIntervalMinutes,
    disabled: o.disabled ?? false,
  };
}

// Pure: whether a channel accrues proactive chance at all. The channels map is
// an allowlist — an entry opts the channel in (its fields then act as
// overrides); no entry or an explicit `disabled: true` means never.
export function proactiveChannelEnabled(p, channelId) {
  const entry = p?.channels?.[channelId];
  return !!entry && !entry.disabled;
}

export function createProactive({ config, log, store, enqueue, rng = Math.random, now = Date.now }) {
  if (!config.proactive?.enabled) return null;
  const counters = new Map(); // channelId -> { n, lastFireMs, initialized }

  function initFromCache(channelId, selfId) {
    const st = stateFor(channelId);
    if (st.initialized) return st;
    st.initialized = true;
    try {
      // Continue the accrual across restarts: human messages since the bot's
      // last cached message in this channel.
      const r = store.countMessagesSinceLastBot(channelId, selfId);
      st.n = r?.n ?? 0;
      st.lastFireMs = r?.lastBotAt ? Date.parse(r.lastBotAt) : 0;
    } catch (err) {
      log.warn({ err: err.message }, 'proactive counter init failed — starting from zero');
    }
    return st;
  }

  function stateFor(channelId) {
    let st = counters.get(channelId);
    if (!st) {
      st = { n: 0, lastFireMs: 0, initialized: false };
      counters.set(channelId, st);
    }
    return st;
  }

  return {
    // Called from listen.js for every human guild message in an allowed channel
    // that was not itself a mention/reply trigger. The channels map is also the
    // proactive allowlist: a channel accrues chance only if it has an entry
    // there (globals supply defaults; absence = no proactive in that channel).
    noteChannelMessage({ channel, selfId }) {
      const channelId = channel.id;
      const entry = config.proactive?.channels?.[channelId];
      if (!entry || entry.disabled) return;
      const cfg = resolveProactiveChannel(config.proactive, channelId);
      const st = initFromCache(channelId, selfId);
      st.n += 1;

      const p = proactiveChance(st.n, cfg);
      if (rng() >= p) return;

      const sinceMin = (now() - st.lastFireMs) / 60_000;
      if (st.lastFireMs && sinceMin < cfg.minIntervalMinutes) {
        log.info({ channelId, sinceMin: Math.round(sinceMin) }, 'proactive: rolled a hit inside the min interval — held');
        return;
      }
      st.lastFireMs = now();
      log.info(
        { channelId, messagesSince: st.n, chancePct: +(p * 100).toFixed(3) },
        'proactive: speaking up'
      );
      enqueue({ channel, trigger: 'proactive', chancePct: +(p * 100).toFixed(3), messagesSince: st.n });
    },

    // The bot actually sent a message in this channel — the accrual restarts.
    resetChannel(channelId) {
      const st = counters.get(channelId);
      if (st) st.n = 0;
    },
  };
}
