# theory

A Discord persona bot bridging [discord.js](https://discord.js.org) and
[OpenRouter](https://openrouter.ai): a character with persistent memory that lives
in your server like a normal member — it reads the room, remembers people, and
speaks when @'d or when it feels like it.

## How it works

Every generation assembles one window and hands it to the model:

1. **System prompt** — persona system prompt + character sheet + orientation (server, channel, time) + memory block
2. **Transcript** — the last 80 messages of the channel, formatted like a chat log (names, ids, replies, attachments)
3. **Memory block** — guild long-term memories, channel short-term memories, and per-user memories for every author in the window
4. **Tools** — the model can search history, read other channels, look up users, react, and read/write its three memory scopes

Triggers: an **@mention** (replies directly) or a **random roll** (default: every
8h tick, 20% chance, guardrailed by recent activity + cooldown; posts a plain
message). A nightly **dream** job consolidates the memory store in two passes:
a **librarian** (merge / prune / decay / promote / compress, plus a rotating
quality pass over the weakest rows of one scope) and a **retrospective** that
reads a bounded window of recent channel messages and learns from recurring
friction — moments where members had to correct the bot. It also diffs world
state: new/deleted channels become lore, new emojis get vision descriptions.

## Private configuration

What must never be committed lives in two places:

**`config.private.json`** (gitignored) — persona name and server ids; `src/config.js`
deep-merges it over the repo defaults:

```json
{
  "persona": { "name": "…" },
  "guildId": "…",
  "channels": { "allowed": [], "watched": [] }
}
```

**`prompts/`** — the three prompt blocks as plain Markdown for easy editing:

| file | committed? | injected as |
|---|---|---|
| `prompts/system-prompt.md` | yes (publishable policy) | the behavioral prompt, top of every system message |
| `prompts/character.md` | **no** — persona | the "Who you are" character sheet |
| `prompts/anchoring.md` | **no** — persona | standing notes, very end of the system message |

- `guildId` is optional (boot-time sanity check only).
- `channels.allowed` — channels where mentions trigger a reply; **empty = all
  channels**. `watched` defaults to `allowed`.

## Tools

The model sees these tools each generation:

| tool | what it does |
|---|---|
| `search_messages` | keyword search over the bot's local message cache (FTS5, every message it can see), 20/page with `page` pagination; accepts `channel_id`, `author_id` and `before`/`after` time bounds |
| `read_channel` | read recent messages of any channel the bot can see |
| `get_message` | fetch ONE message in full: untruncated text, attachment URLs/types, embeds, custom emoji ids (for vision) |
| `look_at_image` | run the vision model on an image URL and get a description |
| `get_user` | profile lookup: avatar, nickname, roles, join date, status (fetched on request) |
| `react` | react to a message with an emoji |
| `memory_write` | save a durable fact — scope `user` / `channel` / `guild`, with `user_ids` tags (tagged memories only surface when a tagged user is present) |
| `memory_search` | semantic search over the memory store (embeddings) with a keyword fallback |
| `memory_list` | browse memories, newest first |
| `memory_update` | rewrite one memory by id; optionally retag its users |
| `memory_delete` | delete one memory by id |
| `memory_link` | link ids belonging to the same person (alts/renames) — retroactively extends tags and unifies presence matching |

Channel layout and emoji names are **pinned reference memories**, not a tool —
the dreamer keeps them fresh (and describes new emojis with vision).

## Setup

1. **Discord app**: [Developer Portal](https://discord.com/developers/applications) → New Application → Bot.
   Enable the **Message Content** privileged intent — login fails without it.
   Server Members / Presence are intentionally *not* required (status is fetched
   on request; enable the Presence toggle if you want `get_user` to see status).
2. **Invite the bot**: OAuth2 → URL Generator → scope `bot`; permissions: View Channels, Send Messages, Read Message History, Add Reactions.
3. **OpenRouter key**: <https://openrouter.ai/keys>.
4. `cp .env.example .env` and fill in `DISCORD_TOKEN` + `OPENROUTER_API_KEY`.
5. Create `config.private.json` (see above) and tune `config.json` if needed.
6. `npm install`
7. Try it without sending anything: `npm run dry`, then @ the bot in your channel — it logs what it *would* send.
8. `npm start`

## Scripts

| command | what it does |
|---|---|
| `npm start` | run the bot |
| `npm run dry` | same, with `DRY_RUN=1` (no messages are sent) |
| `npm run dream` | force a memory-consolidation dream now, print stats (no gateway connection needed) |
| `npm run backfill` | (re)embed every memory missing a vector or changed since — run while the bot is down |
| `npm run backfill-messages` | backfill the local message cache from Discord history (creates its tables) — run once at deploy while the bot is down |
| `npm test` | unit tests (no network, no tokens needed) |

## Configuration reference (`config.json`)

| key | meaning | default |
|---|---|---|
| `model.id` | OpenRouter model slug for chat | `qwen/qwen3.8-27b` |
| `model.dreamModel` | model for nightly consolidation dreams | falls back to `model.id` |
| `model.visionModel` | model for `look_at_image` and emoji vision | `qwen/qwen3.8-27b` |
| `model.reasoning` | reasoning effort: `none` (default) / `low` / `medium` / `high` | `none` |
| `model.temperature` / `model.maxTokens` | sampling + reply length cap | `0.9` / `800` |
| `window.messageLimit` / `window.maxMessageChars` | transcript size | `80` / `300` |
| `memory.budgetChars` | total memory block budget (~4 chars/token) | `10000` |
| `memory.guildTop` / `channelTop` / `perUserTop` | rows fetched per scope | `10` / `10` / `5` |
| `memory.maxContentChars` | per-memory write limit — `memory_write` / `memory_update` reject longer content, and the dream's retrospective refuses over-length lessons (never truncate) | `1000` |
| `memory.maxGuild` / `maxChannel` / `maxUser` | per-scope store caps — the nightly dream prunes over-cap scopes (pinned + reference rows exempt) | `100` / `100` / `100` |
| `embedding.enabled` | off → keyword search only, no vectors written | `true` |
| `embedding.model` / `embedding.dims` | OpenRouter embedding model + explicit dimension count (API default differs — never rely on it) | `openai/text-embedding-3-small` / `512` |
| `embedding.minScore` | vector hits below this cosine are noise (dropped, keyword fallback fills) | `0.3` |
| `embedding.dedupThreshold` | cosine above this = merge candidate for the dreamer's curate pass | `0.95` |
| `embedding.related` | "Related" memories injected into the prompt per generation (0 = off) | `5` |
| `openrouter.referer` / `openrouter.title` / `openrouter.visibility` | OpenRouter app attribution: the app's URL (required to create an app page — its icon comes from that domain's favicon), display name, and `hidden` on the first request to keep it off public rankings | unset / `Theory` / unset |
| `tools.maxIterations` | tool-loop round-trips before forcing an answer | `6` |
| `web.enabled` / `web.maxChars` | the model's `web_fetch` tool (arbitrary http/https GET, SSRF-guarded) and the char cap on what it returns | `true` / `12000` |
| `web.timeoutSeconds` / `web.maxRedirects` | per-fetch timeout and redirect-hop budget | `30` / `10` |
| `proactive.baseChancePct` / `proactive.maxChancePct` | rising fire chance per human message since the bot's last in that channel: `p(n) = min(cap, base·n)`; fires renew every ≈√(π/2b) messages, so cadence self-adjusts to room activity | `0.012` / `10` |
| `proactive.minIntervalMinutes` / `proactive.channels` | burst floor between fires; `channels` is the proactive **allowlist** — an entry opts a channel in (`baseChancePct`, `maxChancePct`, `minIntervalMinutes` as overrides; `disabled: true` opts back out), no entry = no proactive there. Ids live in private config | `120` / `{}` |
| `dream.enabled` / `dream.intervalHours` | memory-store consolidation schedule | `true` / `24` |
| `send.maxChunks` / `minDelayMs` / `maxDelayMs` / `typing` | delivery style | `3` / `2000` / `6000` / `true` |
| `dryRun` | log instead of send (also `DRY_RUN=1` env) | `false` |

## Slash commands

`/flush-channel` (manage-server or application owner): empties theory's channel-scoped memories for
a channel and stamps a context cut — every message older than the flush becomes invisible to the bot.
The command registry is wiped and replaced on boot, so only current-version commands exist.

## Data

SQLite at `data/bot.sqlite` (override with `DB_PATH`), WAL mode, migrated via
`PRAGMA user_version`. Tables: `memories` (three scopes, strength + pinned),
`memory_users` (multi-user tags — presence-gated retrieval), `user_aliases`
(identity links), `users`, `channel_state` (cooldowns), `llm_calls` (tokens +
cost per request), `dream_log`.

Handy ops queries:

```sh
# spend by purpose
sqlite3 data/bot.sqlite "SELECT purpose, COUNT(*), SUM(total_tokens), SUM(cost) FROM llm_calls GROUP BY purpose"
# everything the bot currently believes
sqlite3 data/bot.sqlite "SELECT id, scope, kind, strength, pinned, content FROM memories ORDER BY scope, strength DESC"
# dream history
sqlite3 data/bot.sqlite "SELECT started_at, stats_json FROM dream_log ORDER BY id DESC LIMIT 10"
```

## Notes & known limits

- `search_messages` searches the local message cache (FTS5 keyword index over every
  message the bot can see; `npm run backfill-messages` populates it). Per-message
  embeddings are deliberately out — ~2M messages × 512-dim ≈ 4GB of vectors.
- `get_user` asks for status on demand via REST (`with_presences`); Discord only
  includes it when the application has the Presence intent toggle granted,
  otherwise the field is `unknown`.
- The bot is single-guild by design (memories carry no guild id). Multi-guild
  would mean adding `guild_id` everywhere — deliberate non-goal for now.

Agent-facing architecture map: see `AGENTS.md`.
