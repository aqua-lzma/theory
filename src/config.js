// Loads config.json (repo-safe defaults — no persona, no server ids) and deep-merges
// the gitignored config.private.json overlay on top (persona, guildId, channels —
// values that must never be committed or pushed). Env overrides win over both.
// Everything downstream reads config from here — never read config.json directly.
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)));

const REQUIRED = ['persona.name', 'model.id'];

// Prompt blocks live in prompts/*.md — the system prompt is committed policy;
// character + anchoring are gitignored (persona-specific) and only exist on the
// server and the operator's machine.
function readPrompt(name) {
  try {
    return readFileSync(path.join(ROOT, 'prompts', name), 'utf8').trim();
  } catch {
    return '';
  }
}

function get(obj, dotted) {
  return dotted.split('.').reduce((acc, key) => (acc == null ? undefined : acc[key]), obj);
}

function isPlainObject(v) {
  return v != null && typeof v === 'object' && !Array.isArray(v);
}

function deepMerge(base, over) {
  const out = { ...base };
  for (const [k, v] of Object.entries(over || {})) {
    out[k] = isPlainObject(v) && isPlainObject(base?.[k]) ? deepMerge(base[k], v) : v;
  }
  return out;
}

export function loadConfig(env = process.env) {
  const raw = JSON.parse(readFileSync(path.join(ROOT, 'config.json'), 'utf8'));

  const privatePath = path.join(ROOT, 'config.private.json');
  const hasPrivate = existsSync(privatePath);
  const config = deepMerge(raw, hasPrivate ? JSON.parse(readFileSync(privatePath, 'utf8')) : {});

  Object.assign(config, {
    rootDir: ROOT,
    databasePath: env.DB_PATH || config.databasePath || path.join(ROOT, 'data', 'bot.sqlite'),
    discordToken: env.DISCORD_TOKEN,
    openrouterKey: env.OPENROUTER_API_KEY,
    dryRun: env.DRY_RUN === '1' || env.DRY_RUN === 'true' || config.dryRun === true,
    logLevel: env.LOG_LEVEL || config.logLevel || 'info',
  });

  config.window = { messageLimit: 80, maxMessageChars: 300, ...config.window };
  config.memory = {
    budgetChars: 10000,
    guildTop: 10,
    channelTop: 10,
    perUserTop: 5,
    maxContentChars: 1000, // per-memory write limit, enforced by the memory tools (reject, never truncate)
    maxGuild: 100, // per-scope store caps — the nightly dream prunes over-cap scopes
    maxChannel: 100,
    maxUser: 100,
    ...config.memory,
  };
  config.tools = { maxIterations: 6, searchScan: 200, ...config.tools };
  config.embedding = {
    enabled: true, // false -> everything falls back to keyword search; vectors are best-effort
    model: 'openai/text-embedding-3-small',
    dims: 512, // explicit per call — the API default (1536) would mix spaces if it ever changed
    minScore: 0.3, // vector hits below this cosine are noise — dropped, keyword fallback fills
    dedupThreshold: 0.95, // cosine above this = merge candidate for the dreamer
    related: 5, // "Related" memories injected into the prompt per generation (0 = off)
    ...config.embedding,
  };
  config.proactive = {
    enabled: true,
    baseChancePct: 0.012, // % per human message since the bot's last in that channel;
    maxChancePct: 10, // per-message cap — the chance never approaches 100
    minIntervalMinutes: 120, // burst floor between proactive fires per channel
    channels: {}, // per-channel overrides (private config): "<id>": { baseChancePct, maxChancePct, minIntervalMinutes, disabled }
    ...config.proactive,
  };
  config.dream = { enabled: true, intervalHours: 24, ...config.dream };
  config.web = { enabled: true, maxChars: 12000, timeoutSeconds: 30, maxRedirects: 10, ...config.web };
  config.send = { maxChunks: 3, minDelayMs: 2000, maxDelayMs: 6000, typing: true, ...config.send };
  config.channels = { allowed: [], watched: [], ...config.channels };
  // OpenRouter app attribution: HTTP-Referer (required — it is the app's identity
  // and where the icon/favicon comes from) + display title. No referer -> no app
  // page, calls stay unattributed.
  config.openrouter = {
    referer: env.OPENROUTER_REFERER ?? null,
    title: env.OPENROUTER_TITLE ?? 'Theory',
    visibility: env.OPENROUTER_APP_VISIBILITY ?? null, // 'hidden' on the FIRST request hides the app
    ...config.openrouter,
  };

  // Prompt blocks come ONLY from prompts/*.md (AGENTS.md: no legacy fallbacks —
  // the files are the single home of prompt text). The name comes from the private
  // overlay; character + anchoring only exist on the server / operator machine.
  config.persona = {
    name: config.persona?.name,
    systemPrompt: readPrompt('system-prompt.md'),
    character: readPrompt('character.md'),
    anchoring: readPrompt('anchoring.md'),
  };

  // Dreaming consolidates the memory store; watched defaults to the allowed channels.
  if (!Array.isArray(config.channels.watched) || config.channels.watched.length === 0) {
    config.channels.watched = config.channels.allowed;
  }

  const missing = REQUIRED.filter((key) => {
    const value = get(config, key);
    return value == null || value === '';
  });
  if (!config.persona.systemPrompt) missing.push('prompts/system-prompt.md');
  if (!config.persona.character) missing.push('prompts/character.md');
  if (missing.length) {
    const hint = hasPrivate
      ? 'check config.private.json and the prompts/*.md files'
      : 'config.private.json (gitignored) not found — create it with persona.name, guildId and channels, plus prompts/character.md and prompts/anchoring.md (see README "Private configuration")';
    throw new Error(`config is missing required fields: ${missing.join(', ')} — ${hint}`);
  }
  // Empty allowed = every channel the bot can see (listen.js treats it as allow-all).
  if (!Array.isArray(config.channels.allowed)) {
    throw new Error('config: channels.allowed must be an array of channel ids (empty = all channels)');
  }
  return config;
}
