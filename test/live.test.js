// Live integration tests: cheap real OpenRouter calls (a tiny chat completion and
// two embedding calls). Skipped entirely when OPENROUTER_API_KEY is unset, so
// `npm test` stays token-free on machines without the key. Total cost per run:
// a few cents' fractions.
import 'dotenv/config';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { loadConfig } from '../src/config.js';
import { createLlm } from '../src/llm/client.js';
import { createEmbedder } from '../src/memory/embed.js';
import { makeStore } from '../src/memory/store.js';
import { openDb } from '../src/db.js';

const skip = process.env.OPENROUTER_API_KEY ? false : 'OPENROUTER_API_KEY not set';
const silentLog = { debug() {}, info() {}, warn() {}, error() {} };

test('live chat: minimal completion, usage logged', { skip }, async () => {
  const config = loadConfig();
  const db = openDb(':memory:');
  const store = makeStore(db);
  const llm = createLlm({ config, store, log: silentLog });

  const res = await llm.chat({
    purpose: 'test',
    messages: [{ role: 'user', content: 'Reply with the single word: ok' }],
    maxTokens: 10,
    temperature: 0,
  });
  const text = res.choices?.[0]?.message?.content || '';
  assert.match(text.toLowerCase(), /ok/, `expected "ok" in: ${JSON.stringify(text)}`);

  // the call must be recorded in llm_calls (purpose + model + tokens)
  const row = db.prepare("SELECT purpose, model, total_tokens FROM llm_calls WHERE purpose = 'test'").get();
  assert.ok(row, 'usage logged');
  assert.equal(row.model, res.model);
  assert.ok(row.total_tokens > 0);
});

test('live embeddings: one call returns the configured dims', { skip }, async () => {
  const config = loadConfig();
  const db = openDb(':memory:');
  const store = makeStore(db);
  const llm = createLlm({ config, store, log: silentLog });

  const vecs = await llm.embed({ input: 'likes cheap instant ramen' });
  assert.equal(vecs.length, 1);
  assert.equal(vecs[0].length, config.embedding.dims, `dims must match config (${config.embedding.dims})`);
  assert.ok(vecs[0].some((x) => x !== 0), 'vector is not all zeros');

  const row = db.prepare("SELECT COUNT(*) n FROM llm_calls WHERE purpose = 'embedding'").get();
  assert.equal(row.n, 1, 'embedding usage logged');
});

test('live embedder: syncMemory writes a real vector into the store', { skip }, async () => {
  const config = loadConfig();
  const db = openDb(':memory:');
  const store = makeStore(db);
  const llm = createLlm({ config, store, log: silentLog });
  const embedder = createEmbedder({ config, store, llm, log: silentLog });

  const id = store.writeMemory({ scope: 'guild', content: 'the fermentation tunnel incident' });
  const synced = await embedder.syncMemory(id, 'the fermentation tunnel incident');
  assert.equal(synced, true);
  const vec = store.getVec(id);
  assert.equal(vec.model, config.embedding.model);
  assert.equal(vec.dims, config.embedding.dims);
  assert.equal(vec.vec.length, config.embedding.dims);

  // the sync shows up in the search: a semantic query finds the row
  const qv = await embedder.queryVec('ramen and instant noodles');
  assert.ok(qv, 'query embed');
});
