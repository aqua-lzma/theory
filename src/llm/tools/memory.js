// Memory tools exposed to the model — the bot's own long-term mind, mirroring the
// magic-context shape: scoped memories with search, update, delete, list.
export function createMemoryTools(ctx) {
  const { store, current } = ctx;

  const rowView = (r) => ({
    id: r.id,
    scope: r.scope,
    kind: r.kind,
    content: r.content,
    user_id: r.user_id,
    channel_id: r.channel_id,
    strength: r.strength,
    pinned: !!r.pinned,
  });

  return [
    {
      name: 'memory_write',
      description:
        'Remember something durable. Scopes: "user" — a fact about one person (pass their user_id); "channel" — the running storyline of a channel (channel_id defaults to the current one); "guild" — server-wide lore everyone would remember. Write facts, not chatter: tastes, projects, timezones, running jokes, grudges, notable events.',
      parameters: {
        type: 'object',
        properties: {
          scope: { type: 'string', enum: ['user', 'channel', 'guild'] },
          content: { type: 'string', description: 'Short third-person note, e.g. "likes cheap instant ramen".' },
          kind: { type: 'string', enum: ['fact', 'preference', 'event', 'observation'] },
          user_id: { type: 'string', description: 'Required when scope is "user".' },
          channel_id: { type: 'string', description: 'For scope "channel"; defaults to the current channel.' },
          pinned: { type: 'boolean', description: 'Pin so it is always included and never decays. Use sparingly.' },
        },
        required: ['scope', 'content'],
      },
      handler: async ({ scope, content, kind = 'fact', user_id, channel_id, pinned = false }) => {
        if (scope === 'channel' && !channel_id) channel_id = current.channel.id;
        const id = store.writeMemory({
          scope,
          content,
          kind,
          user_id: user_id || null,
          channel_id: channel_id || null,
          source: 'model',
          pinned,
        });
        return { id, saved: String(content).slice(0, 120) };
      },
    },
    {
      name: 'memory_search',
      description: 'Search your memories by keywords. Use before memory_write to avoid duplicates.',
      parameters: {
        type: 'object',
        properties: {
          query: { type: 'string', description: 'Keywords; all must appear in the memory.' },
          scope: { type: 'string', enum: ['user', 'channel', 'guild'] },
          user_id: { type: 'string' },
          channel_id: { type: 'string' },
          limit: { type: 'integer' },
        },
        required: ['query'],
      },
      handler: async ({ query, scope, user_id, channel_id, limit = 10 }) => ({
        results: store.searchMemories({ query, scope, user_id, channel_id, limit }).map(rowView),
      }),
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
      description: 'Rewrite one of your memories by id (search or list first to find ids).',
      parameters: {
        type: 'object',
        properties: {
          id: { type: 'integer' },
          content: { type: 'string' },
          pinned: { type: 'boolean' },
        },
        required: ['id'],
      },
      handler: async ({ id, content, pinned }) => {
        const row = store.updateMemory(Number(id), { content, pinned });
        if (!row) throw new Error(`no memory with id ${id}`);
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
  ];
}
