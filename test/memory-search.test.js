import { test } from 'node:test';
import assert from 'node:assert/strict';
import { openDb } from '../src/db.js';
import { makeStore } from '../src/memory/store.js';
import { createMemoryTools } from '../src/llm/tools/memory.js';
import { vecToBlob } from '../src/memory/embed.js';

const MODEL = 'test/model';
const DIMS = 8;

// Deterministic toy embedder with a tiny synonym lexicon: "hot drinks" lights the
// same coordinate as "likes tea" — that IS the semantic match being tested.
const WORDS = [
  ['tea', 'drink', 'drinks', 'brew'],
  ['ramen', 'noodles', 'noodle'],
  ['game', 'games', 'gaming', 'night'],
  ['anime', 'manga'],
  ['work', 'job'],
  ['run', 'runs'],
  ['evening', 'late'],
  ['cold', 'winter'],
];
function toyVec(text) {
  const v = new Float32Array(DIMS);
  for (const w of text.toLowerCase().split(/\W+/)) {
    const i = WORDS.findIndex((syns) => syns.includes(w));
    if (i >= 0) v[i] = 1;
  }
  return v; // all-zero = no signal — vec hits score 0 and must be dropped
}

function makeTools({ embedEnabled = true } = {}) {
  const store = makeStore(openDb(':memory:'));
  const embedder = {
    enabled: embedEnabled,
    model: MODEL,
    dims: DIMS,
    queryVec: async (text) => (embedEnabled ? toyVec(text) : null),
  };
  const tools = createMemoryTools({
    store,
    config: { memory: { maxContentChars: 1000 }, embedding: { minScore: 0.3 } },
    embedder,
    current: { channel: { id: 'ch1' } },
  });
  return { store, tools, search: tools.find((t) => t.name === 'memory_search') };
}

async function seed(store) {
  const tea = store.writeMemory({ scope: 'user', user_id: '1', content: 'likes tea' });
  const ramen = store.writeMemory({ scope: 'user', user_id: '1', content: 'loves cheap instant ramen' });
  const game = store.writeMemory({ scope: 'guild', content: 'organizes the monthly game night' });
  for (const [id, text] of [
    [tea, 'likes tea'],
    [ramen, 'loves cheap instant ramen'],
    [game, 'organizes the monthly game night'],
  ]) {
    store.setVec(id, MODEL, DIMS, vecToBlob(toyVec(text)));
  }
  return { tea, ramen, game };
}

test('hybrid search: semantic hit without any shared keyword', async () => {
  const { search, store } = makeTools();
  const { tea, ramen, game } = await seed(store);
  // "hot drinks" shares no word with "likes tea" — only the vector path finds it.
  const res = await search.handler({ query: 'hot drinks', limit: 10 });
  assert.deepEqual(
    res.results.map((r) => r.id),
    [tea],
    'tea via meaning; zero-score rows dropped by minScore'
  );
});

test('hybrid search: scope filter applies after vector fetch', async () => {
  const { search, store } = makeTools();
  const { tea, game } = await seed(store);
  // the query lights tea+game+night coordinates; scope=guild must drop the user row
  const res = await search.handler({ query: 'tea night games drinks', scope: 'guild', limit: 10 });
  assert.ok(res.results.some((r) => r.id === game), 'guild row returned in guild scope');
  assert.ok(!res.results.some((r) => r.id === tea), 'user row excluded by scope filter');
  assert.equal(res.results[0].id, game, 'best semantic score first');
});

test('hybrid search: keyword fallback fills when the vector path misses', async () => {
  const { search, store } = makeTools();
  const { ramen } = await seed(store);
  // "cheap" lights nothing in the toy space; keywords still find the row
  const res = await search.handler({ query: 'cheap', limit: 5 });
  assert.ok(res.results.some((r) => r.id === ramen), 'keyword fallback finds the row');
});

test('hybrid search: disabled embedder degrades to pure keyword search', async () => {
  const { search, store } = makeTools({ embedEnabled: false });
  const { ramen } = await seed(store);
  const res = await search.handler({ query: 'instant ramen', limit: 5 });
  assert.ok(res.results.some((r) => r.id === ramen), 'keyword path still works');
});

test('hybrid search: dedupe between vector and keyword hits', async () => {
  const { search, store } = makeTools();
  const { ramen } = await seed(store);
  const res = await search.handler({ query: 'ramen', limit: 10 });
  assert.equal(res.results.filter((r) => r.id === ramen).length, 1, 'both paths hit ramen — shown once');
});
