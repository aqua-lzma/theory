// Memory tools exposed to the model — the bot's own long-term mind, mirroring the
// magic-context shape: scoped memories with search, update, delete, list.
import { mergeHybridResults } from '../../memory/embed.js';

export function createMemoryTools(ctx) {
  const { store, current, config, embedder } = ctx;
  const maxContentChars = config.memory.maxContentChars;

  const assertContentFits = (content) => {
    const text = String(content ?? '').trim();
    if (text.length > maxContentChars) {
      throw new Error(
        `memory too long: ${text.length} chars (limit ${maxContentChars}) — write a shorter third-person note instead`
      );
    }
  };

  const rowView = (r) => ({
    id: r.id,
    scope: r.scope,
    kind: r.kind,
    content: r.content,
    user_id: r.user_id,
    channel_id: r.channel_id,
    users: r.users || [],
    user_tags: r.user_tags || [],
    strength: r.strength,
    pinned: !!r.pinned,
  });

  return [
    {
      name: 'memory_write',
      description:
        'Remember something durable. Scopes: "guild" — server-wide lore everyone would remember; "channel" — the running storyline of a channel (channel_id defaults to the current one); "user" — a fact bound to exactly one person (pass user_id). Tag memories about specific people with user_ids: tagged memories only surface in context when one of those users is present in the conversation. Write facts, not chatter: tastes, projects, timezones, running jokes, grudges, notable events.',
      parameters: {
        type: 'object',
        properties: {
          scope: { type: 'string', enum: ['user', 'channel', 'guild'] },
          content: {
            type: 'string',
            description: `Short third-person note, e.g. "likes cheap instant ramen". Hard limit ${maxContentChars} characters — longer writes are rejected.`,
          },
          kind: { type: 'string', enum: ['fact', 'preference', 'event', 'observation'] },
          user_id: { type: 'string', description: 'Required when scope is "user".' },
          user_ids: {
            type: 'array',
            items: { type: 'string' },
            description:
              'Discord user ids this memory is about (one or many). Tagged memories are presence-gated: they are only included in the prompt when one of these users appears in the recent messages.',
          },
          channel_id: { type: 'string', description: 'For scope "channel"; defaults to the current channel.' },
          pinned: { type: 'boolean', description: 'Pin so it is always included and never decays. Use sparingly.' },
        },
        required: ['scope', 'content'],
      },
      handler: async ({ scope, content, kind = 'fact', user_id, user_ids, channel_id, pinned = false }) => {
        assertContentFits(content);
        if (scope === 'channel' && !channel_id) channel_id = current.channel.id;
        const id = store.writeMemory({
          scope,
          content,
          kind,
          user_id: user_id || null,
          channel_id: channel_id || null,
          source: 'model',
          pinned,
          user_ids,
        });
        // Best-effort vector sync — a failure leaves keyword search working.
        const embedded = embedder?.enabled ? await embedder.syncMemory(id, content) : false;
        return { id, saved: String(content).slice(0, 120), embedded };
      },
    },
    {
      name: 'memory_search',
      description:
        'Search your memories semantically (meaning, not just keywords) with a keyword fallback. Use before memory_write to avoid duplicates.',
      parameters: {
        type: 'object',
        properties: {
          query: { type: 'string', description: 'What to remember — plain language works; exact words also work.' },
          scope: { type: 'string', enum: ['user', 'channel', 'guild'] },
          user_id: { type: 'string' },
          channel_id: { type: 'string' },
          limit: { type: 'integer' },
        },
        required: ['query'],
      },
      handler: async ({ query, scope, user_id, channel_id, limit = 10 }) => {
        const cap = Math.min(Math.max(limit, 1), 50);
        let hits = [];
        const qv = embedder?.enabled ? await embedder.queryVec(query) : null;
        if (qv) {
          // Semantic hits first; scope/tag filters applied before counting touches.
          const vecHits = store
            .vecSearch({ vec: qv, model: embedder.model, dims: embedder.dims, limit: cap * 2 })
            .filter((h) => h.score >= config.embedding.minScore);
          const rows = store
            .listByIds(vecHits.map((h) => h.id), { touch: false })
            .filter(
              (r) =>
                (!scope || r.scope === scope) &&
                (!user_id || r.user_id === user_id) &&
                (!channel_id || r.channel_id === channel_id)
            );
          const scoreById = new Map(vecHits.map((h) => [h.id, h.score]));
          hits = mergeHybridResults(
            rows.map((r) => ({ ...r, score: scoreById.get(r.id) ?? 0 })),
            [],
            cap
          );
        }
        if (hits.length < cap) {
          const keyword = store.searchMemories({ query, scope, user_id, channel_id, limit: cap });
          hits = mergeHybridResults(hits, keyword, cap);
        }
        store.touchHits(hits.map((r) => r.id));
        return { results: hits.map(rowView) };
      },
    },
    {
      name: 'memory_list',
      description: 'Browse your memories without a query, newest first. Filter by scope and/or owner.',
      parameters: {
        type: 'object',
        properties: {
          scope: { type: 'string', enum: ['user', 'channel', 'guild'] },
          user_id: { type: 'string' },
          channel_id: { type: 'string' },
          limit: { type: 'integer' },
        },
      },
      handler: async ({ scope, user_id, channel_id, limit = 25 }) => ({
        results: store.listMemories({ scope, user_id, channel_id, limit }).map(rowView),
      }),
    },
    {
      name: 'memory_update',
      description: 'Rewrite one of your memories by id (search or list first to find ids); optionally retag its users.',
      parameters: {
        type: 'object',
        properties: {
          id: { type: 'integer' },
          content: { type: 'string' },
          pinned: { type: 'boolean' },
          user_ids: { type: 'array', items: { type: 'string' }, description: 'Replaces the memory\'s user tags.' },
        },
        required: ['id'],
      },
      handler: async ({ id, content, pinned, user_ids }) => {
        assertContentFits(content);
        const row = store.updateMemory(Number(id), { content, pinned });
        if (!row) throw new Error(`no memory with id ${id}`);
        if (typeof content === 'string' && embedder?.enabled) await embedder.syncMemory(Number(id), row.content);
        if (Array.isArray(user_ids)) return rowView(store.setMemoryUsers(Number(id), user_ids));
        return rowView(row);
      },
    },
    {
      name: 'memory_delete',
      description: 'Delete one of your memories by id — for things that are wrong or no longer matter.',
      parameters: {
        type: 'object',
        properties: { id: { type: 'integer' } },
        required: ['id'],
      },
      handler: async ({ id }) => {
        if (!store.deleteMemory(Number(id))) throw new Error(`no memory with id ${id}`);
        return { deleted: Number(id) };
      },
    },
    {
      name: 'memory_link',
      description:
        'Link Discord ids that belong to the same person (alts, renames). Retroactively extends existing memories: every memory tagged any linked id gains the others as tags, and presence checks treat them as one person.',
      parameters: {
        type: 'object',
        properties: {
          user_id: { type: 'string', description: 'The primary id.' },
          alias_ids: { type: 'array', items: { type: 'string' }, description: 'Other ids of the same person.' },
        },
        required: ['user_id', 'alias_ids'],
      },
      handler: async ({ user_id, alias_ids }) => store.linkUsers(user_id, alias_ids),
    },
  ];
}
