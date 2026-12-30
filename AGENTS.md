# AGENTS.md — codebase map for agents

Read this file first. It is the navigation layer: find the file you need here,
read only that file, make your change. Don't read the whole tree to "get context" —
that's what this map is for. When you add or move code, update this file in the
same change.

## What this project is

A single-persona Discord bot (discord.js v14) whose replies come from an
OpenRouter chat model with tool calling. It behaves like a normal member:
triggered by @mentions or a rare random roll, with persistent memory in SQLite
(guild / user / channel scopes) and a nightly "dream" consolidation job.

## Data flow (one generation)

```
trigger                     one job = { channel, trigger, triggerMessage? }
  ├─ mention   src/discord/listen.js        (messageCreate, @bot or reply-to-bot in allowed channel)
  └─ proactive src/triggers/proactive.js    (rising chance per message since bot's last)
        │
        ▼
src/queue.js                one generation at a time; proactive dropped if busy,
        │                   mentions coalesce to one pending job
        ▼
src/pipeline.js             the orchestrator — start reading here
        ├─ src/discord/transcript.js      last N messages → chat log (pure fn: formatTranscript)
        ├─ src/memory/assemble.js         three memory scopes → "Things you remember" block
        ├─ src/prompt.js                  system + user message text
        ├─ src/llm/loop.js                model ↔ tools until text/silence/cap
        │     └─ src/llm/tools/…          registry.js + discord.js + memory.js
        └─ src/discord/send.js            chunk ≤1900, typing + delay, DRY_RUN aware
```

Schedulers: `src/triggers/dream.js` → `src/memory/dream.js` (nightly
consolidation: librarian + retrospective; parse/apply ops are pure). The
proactive trigger is not a scheduler — it rides messageCreate in `listen.js`.
Boot: `src/index.js`.

## File map

| file | responsibility | touch when… |
|---|---|---|
| `src/index.js` | boot order, login, intent-error hint | wiring a new subsystem |
| `src/config.js` | load config.json + gitignored config.private.json overlay + prompts/*.md blocks, defaults, env overrides | adding a config key (update README table too) |
| `src/db.js` | sqlite open + single clean base migration | schema changes (edit the base, rebuild the store) |
| `src/memory/store.js` | ALL sql; scope validation; tags, aliases, decay/promote | new queries or memory semantics |
| `src/memory/assemble.js` | memory block for the prompt (id-prefixed lines) + trim order + presence gating + "Related" relevance injection (leftover budget, presence-gated) | memory budget/format changes |
| `src/memory/dream.js` | librarian + retrospective over the friction window; curate rotation, compress op, store-cap pruning; op parsing/application | dream behavior |
| `src/memory/reference.js` | pinned reference memories + world diff (channels/emojis, emoji vision) | world-diff behavior |
| `src/memory/embed.js` | vector helpers (pure: cosine/dedup/merge) + embedder over OpenRouter embeddings; vector sync + hybrid search plumbing | embedding model/space/dedup changes |
| `src/llm/client.js` | OpenRouter call (chat + embeddings) + app-attribution headers + usage/cost logging | switching SDK/endpoint |
| `src/llm/loop.js` | tool loop, silence semantics | loop policy (caps, nudges) |
| `src/llm/tools/discord.js` | search (guild+channel), read_channel, get_message, look_at_image, get_user, react | new Discord capability |
| `src/llm/tools/memory.js` | memory_write/search/list/update/delete/link | new memory capability |
| `src/llm/tools/web.js` | `web_fetch` (http/https GET → text/markdown/html; SSRF guard incl. every redirect hop; streamed byte cap) | new web capability |
| `src/discord/listen.js` | messageCreate: tracking + cache write + mention/reply trigger + proactive accrual roll | trigger rules |
| `src/triggers/proactive.js` | message-count-driven proactive: rising chance `min(cap, base·n)` per message since the bot's last; counter resets on send; `channels` map is the proactive allowlist | proactive cadence/curve |
| `src/discord/commands.js` | slash commands: boot-time registry wipe + /flush-channel | command surface |
| `src/discord/transcript.js` | transcript formatting (pure fn exported) | transcript format |
| `src/discord/send.js` | chunking, delay, DRY_RUN (chunkMessage pure) | delivery behavior |
| `src/prompt.js` | assembles system prompt (prompts/*.md + runtime facts) + user message | runtime context injection; static rules live in prompts/system-prompt.md |
| `src/pipeline.js` | orchestration of one generation | order of steps |
| `src/queue.js` | concurrency policy | concurrency |
| `test/*.test.js` | node:test unit tests | every behavior change |

## Conventions & invariants (don't break these)

- **ESM only** (`"type": "module"`), Node ≥ 20, no build step, no TypeScript.
- **All SQL lives in `src/memory/store.js`.** Other modules never see the db handle.
- **Timestamps are ISO UTC strings written from JS** (`nowIso()`), never
  `datetime('now')` — so `Date.parse` works on everything read back.
- **Memory scope rules** are enforced in `store.writeMemory`: `user` needs
  `user_id`, `channel` needs `channel_id`, `guild` has neither.
- **Tool errors are returned, not thrown**: handlers may `throw`; `loop.js`
  catches and feeds `{ error }` back to the model as a tool result.
- **Silence is a feature**: empty model output on a proactive trigger means
  "nothing to say" — never treat it as an error.
- **Schema is one clean base migration**: changes edit the base in `db.js` and are
  applied to the server by hand-ALTER or store rebuild — no migration chains.
- **Trim order for the memory block** (assemble.js): person sections first, then
  channel, then guild; pinned rows rank first in every query.
- **Memory limits are layered**: the memory tools enforce `memory.maxContentChars`
  per write (reject, never truncate); the dreamer prunes scopes over
  `memory.maxGuild/maxChannel/maxUser` and compresses over-long rows via the
  `compress` op; the store's 2000-char slice is only a
  backstop — dream `[ref:*]` reference chunks (1800 chars) must survive it, so
  never lower it below that.
- **Dream reads a bounded friction window**: the nightly dream reads recent cached
  messages since its last run from the local message cache (≤300 messages, 24k
  chars total) for the retrospective pass — the only channel reading the dreamer
  does, and the only one via the cache rather than REST. Everything else
  it sees comes from the store: changed memories, the rotating curate slice
  (guild → channel → user), over-long rows, and the world diff.
- **Embeddings are candidates, not truth** (src/memory/embed.js): user tags stay
  the identity layer; vectors never replace attribution. One vector per memory,
  model+dims stored per row — a row in another space is invisible to searches.
  Sync is best-effort (failures leave the vector missing; keyword search still
  works) and `npm run backfill` repairs at deploy time while the bot is down.
  Deterministic prompt sections always beat the "Related" injection; Related rows
  are presence-gated like everything else and never repeat a row already shown.
  Schema note: existing stores need a hand-ALTER to add `memory_vecs` before the
  bot restarts (the base migration only runs on fresh DBs) — deploy order is
  ALTER → restart → backfill.
- **`config.private.json` + `prompts/character.md` / `prompts/anchoring.md` are
  gitignored** — persona name, character, anchoring, guild id and channel ids live
  only there (and on the server). The repo must contain no persona-specific info;
  `prompts/system-prompt.md` is the one persona-adjacent text that IS committed
  (it is publishable policy).
- **Persona and memories are strictly separate** — the snapshot's persona/prompt
  sections are the source of truth for config; server memories never shape them.
- **Multi-user memories**: tags live in `memory_users`; presence gating expands
  through `user_aliases` (written by `memory_link`) so memories follow the person,
  not the account. Dream merges must union tags before deleting absorbed rows.
- **Reference memories** (`[ref:channels]`, `[ref:emojis]`, pinned) are the
  dreamer's world snapshot — the dream rewrites them in place after diffing.
- **No legacy preservation.** This is a young, single-operator project: when a change
  makes an old config shape, schema, or file location obsolete, delete the old one
  outright — no fallbacks, no compat branches, nothing "kept for existing users." The
  DB schema lives as a single clean base migration in `db.js`; data-fix or migration
  scripts never go into git — they live on the deploy host only. If the schema
  changes, edit the base schema and hand-ALTER or rebuild the store on the server.
  Prompt text lives only in
  `prompts/*.md` (`system-prompt.md` committed; `character.md` and `anchoring.md`
  gitignored) — nothing prompt-shaped belongs in config files.
- **No SLA — downtime is free.** Backfills (`npm run backfill`,
  `npm run backfill-messages`) are deploy-time scripts run while the bot is down;
  never build runtime self-healing/recovery machinery for them, and don't bother
  with graceful degradation *of the backfill itself* (the bot's runtime fallbacks
  for missing vectors/empty cache stay, they just don't self-repair).
- **`node_modules` and `package-lock.json` are disposable.** No lockfile hygiene
  ceremony: if a fix needs either deleted, delete it and `npm install` again —
  nobody audits the lockfile.
- **DRY_RUN**: `sendPersonaMessage` logs instead of sending; keep it the single
  choke point for outgoing text.

## Recipes

**Add a tool** (e.g. `pin_message`):
1. Add `{ name, description, parameters (JSON Schema), handler }` to the array in
   `src/llm/tools/discord.js` (or `memory.js` for memory ops). `ctx` gives you
   `{ client, config, log, store, current: { channel, guild, trigger } }`.
2. Handler returns a plain object or throws — the loop handles both.
3. No registration needed elsewhere; `registry.js` picks the array up.
4. If it's testable pure logic, export it and add a test.

**Add a trigger**: mirror `src/triggers/proactive.js` — a module exporting a
factory `createX({ config, log, store, enqueue })` (or `startX` for timers) that
calls `enqueue({ channel, trigger: 'x' })`; wire it in `src/index.js`; handle the
new trigger name in `src/prompt.js` (buildUserMessage) and `src/queue.js`
(dropping policy for non-mention triggers).

**Change the persona**: edit `prompts/system-prompt.md` (rules — committed),
`prompts/character.md` and `prompts/anchoring.md` (identity + standing notes —
gitignored), and `config.private.json` for the name.

**Schema change**: edit the base migration in `db.js` directly. On the server, hand-ALTER
the store or rebuild it with your operator-side scripts — whichever is faster.

**Debug spend**: `sqlite3 data/bot.sqlite "SELECT purpose, COUNT(*), SUM(cost) FROM llm_calls GROUP BY purpose"`.

## Testing rules

- `npm test` runs `node --test test/` — no network, no tokens, in-memory sqlite.
  The exception is `test/live.test.js`: three cheap real OpenRouter calls (one
  10-token chat, two embeddings) that skip when `OPENROUTER_API_KEY` is unset —
  with a key present they run and cost a fraction of a cent per suite.
- Pure logic is exported for tests: `formatTranscript`, `chunkMessage`,
  `dateOrSnowflakeToSnowflake`, `parseDreamOps`, `applyDreamOps`,
  `buildDreamPrompt`, `nextCurateScope`, `renderFrictionWindow`,
  `restMessageToTranscript`, `cosineSimilarity`, `dedupPairs`,
  `mergeHybridResults`, `mentionsName`, `cacheRowToTranscript`. Keep new logic
  pure where possible and test the pure part.
- `test/imports.test.js` imports every module (except `index.js`, which runs
  main) to catch syntax/import breakage — add new modules there.

## Known limits / roadmap

- `search_messages` reads the local message cache (`messages` + `message_fts`,
  backfilled by `npm run backfill-messages`, kept current by the listeners) —
  per-message embeddings remain out on purpose (~2M messages × 512-dim ≈ 4GB of
  vectors). Memory embeddings already exist (memory_vecs + JS cosine scan;
  sqlite-vec unnecessary at this scale).
- Notes/intentions (deferred with conditions, surfacing when they come true) not
  yet modeled — would be a new table + tools (`note_write/list/dismiss`).
- Single guild by design; multi-guild = add `guild_id` to memories/users/channel_state.
- Slash-command admin surface (`/memory list`, `/reload`) not built.
